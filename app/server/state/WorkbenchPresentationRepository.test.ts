/*
 * No production exports. Protect cross-daemon grouping, app-owned draft revisions, hidden folders, retained imports and
 * legacy saved selections, home folders (draft hand-off, promotions grouped once) and their pinned- and snoozed-folder
 * conversions.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { processLogPrefix } from "workbench-shared/process/process-log";
import { applyWorkbenchDatabaseSchema } from "workbench-shared/database/schema/schema-history";
import { presentationSchema } from "workbench-shared/state/workbench-presentation-schema";
import { captureTestOutput } from "../../../test/capture-test-output.mts";
import { DaemonIdSchema, FolderIdSchema, ProjectIdSchema, ProjectIdentityKeySchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchPresentationRepository from "./WorkbenchPresentationRepository";

const first = DaemonIdSchema.parse("4f29787d-5a30-4c4c-9d1f-224913a3468c");
const second = DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2029");
const remote = ProjectIdentityKeySchema.parse("remote://example.test/owner/repo");
const projectId = ProjectIdSchema.parse("b597a4b6-7af9-41f1-83ea-a53aed6f3b0a");
const draftId = "2d64382a-c7e5-456a-9ee5-6e16de89453d";
const selection = {
  kind: "custom" as const,
  settings: {
    agentPath: null, harness: "codex" as const, model: "test",
    reasoningEffort: null, serviceTier: null,
  },
};

function catalog(rootPath: string, identityKey = remote) {
  return { data: [{
    identityKey, rootIdentityKeys: [identityKey],
    project: {
      id: projectId, kind: "git" as const, name: "repo", relativePath: "repo",
      rootPath, lastCommitTimeMs: null,
      roots: [{ id: "repo", isPrimary: true, name: "repo", relativePath: "repo", rootPath }],
    },
  }] };
}

test("readers share one frozen snapshot until a write or revision change replaces it", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-");
  const databasePath = path.join(temporary.path, "presentation.sqlite3");
  const repository = new WorkbenchPresentationRepository({ databasePath });
  try {
    await repository.start();
    const empty = repository.read();
    assert.equal(repository.read(), empty, "an unchanged revision serves the same snapshot");
    assert.throws(() => { (empty.projects as unknown[]).push({}); }, TypeError, "shared snapshots cannot be edited in place");

    const registered = repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    assert.notEqual(registered, empty);
    assert.equal(repository.read(), registered);
    assert.equal(registered.projects.length, 1);

    const other = new Database(databasePath);
    try {
      other.prepare("UPDATE presentation_projects SET label = 'renamed'").run();
      other.prepare("UPDATE presentation_metadata SET revision = revision + 1").run();
    } finally { other.close(); }
    assert.equal(repository.read().projects[0]!.label, "renamed", "a revision written elsewhere is read fresh");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("attachment admission order survives replacement, removal and reopen", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    repository.mutate({ kind: "putDraft", expectedRevision: null, draft: {
      id: draftId, logicalProjectId: repository.read().projects[0]!.id,
      target: { daemonId: first, projectId }, prompt: "images", selection, updatedAt: 1,
    } });
    const content = Buffer.from("image");
    const hash = createHash("sha256").update(content).digest("hex");
    const image = { kind: "image" as const, count: 1, mediaType: "image/png" as const, hash };
    for (const id of ["z-first", "a-second", "m-third"]) {
      repository.putAttachmentChunk(draftId, id, 0, content);
      repository.completeAttachment(draftId, id, image);
    }
    repository.completeAttachment(draftId, "z-first", image);
    assert.deepEqual(repository.read().drafts[0]!.attachments.map(item => item.id), ["z-first", "a-second", "m-third"]);
    repository.mutate({ kind: "deleteAttachment", draftId, attachmentId: "a-second",
      expectedRevision: repository.read().drafts[0]!.revision });
    await repository.close();
    await repository.start();
    assert.deepEqual(repository.read().drafts[0]!.attachments.map(item => item.id), ["z-first", "m-third"]);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a file completes without a client digest, streams back by chunk, and a project file joins as a pointer", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    repository.mutate({ kind: "putDraft", expectedRevision: null, draft: {
      id: draftId, logicalProjectId: repository.read().projects[0]!.id,
      target: { daemonId: first, projectId }, prompt: "files", selection, updatedAt: 1,
    } });
    repository.putAttachmentChunk(draftId, "zip", 0, Buffer.from("hello "));
    repository.putAttachmentChunk(draftId, "zip", 1, Buffer.from("world"));
    repository.completeAttachment(draftId, "zip", { kind: "file", count: 2, mediaType: "application/zip", name: "repo.zip" });
    repository.mutate({ kind: "putProjectFileAttachment", draftId, expectedRevision: repository.read().drafts[0]!.revision,
      attachment: { id: "csv", name: "big.csv", path: "/desktop/repo/big.csv", bytes: 9 } });
    assert.deepEqual(repository.read().drafts[0]!.attachments, [
      { id: "zip", kind: "file", mediaType: "application/zip", name: "repo.zip", bytes: 11,
        contentHash: createHash("sha256").update("hello world").digest("hex") },
      { id: "csv", kind: "projectFile", name: "big.csv", path: "/desktop/repo/big.csv", bytes: 9 },
    ]);
    const stored = repository.readAttachment(draftId, "zip");
    // Reading the next chunk while another write runs proves no cursor stays open across the stream.
    const chunks: Buffer[] = [];
    for (const chunk of stored?.chunks() ?? []) {
      chunks.push(chunk.content);
      repository.mutate({ kind: "setDraftPriority", draftId, expectedRevision: repository.read().drafts[0]!.revision,
        pinned: chunks.length === 1, snoozed: false });
    }
    assert.equal(Buffer.concat(chunks).toString(), "hello world");
    assert.equal(repository.readAttachment(draftId, "csv"), undefined);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("hidden folders persist per project, repeat idempotently and never hide the last registered folder", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const laptop = { daemonId: second, projectId };
    const desktop = { daemonId: first, projectId };
    const hidden = repository.mutate({ kind: "setLocationsHidden", logicalProjectId, targets: [laptop], hidden: true });
    assert.deepEqual(hidden.hiddenLocations, [{ logicalProjectId, target: laptop }]);
    assert.equal(repository.mutate({ kind: "setLocationsHidden", logicalProjectId, targets: [laptop], hidden: true }).revision,
      hidden.revision);
    assert.throws(() => repository.mutate({ kind: "setLocationsHidden", logicalProjectId, targets: [desktop], hidden: true }),
      /at least one visible folder/u);
    await repository.close();
    await repository.start();
    assert.deepEqual(repository.read().hiddenLocations, [{ logicalProjectId, target: laptop }]);
    assert.deepEqual(repository.mutate({ kind: "setLocationsHidden", logicalProjectId, targets: [laptop], hidden: false })
      .hiddenLocations, []);

    const library = ProjectIdentityKeySchema.parse("workbench-library");
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/.workbench", library) });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/.workbench", library) });
    const libraryProjectId = repository.read().projects.find(project => project.matchKey === library)!.id;
    assert.throws(() => repository.mutate({ kind: "setLocationsHidden", logicalProjectId: libraryProjectId,
      targets: [laptop], hidden: true }), /always stays visible/u);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("one remote groups locations but drafts retain a concrete daemon target across reopen", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-");
  const root = temporary.path;
  const databasePath = path.join(root, "presentation.sqlite3");
  const repository = new WorkbenchPresentationRepository({ databasePath });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/repo") });
    const initial = repository.read();
    assert.equal(initial.projects.length, 1);
    assert.equal(initial.locations.length, 2);
    const logicalProjectId = initial.projects[0]!.id;
    const draft = { id: draftId, logicalProjectId,
      target: { daemonId: second, projectId }, prompt: "hello", selection, updatedAt: 1 };
    const saved = repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).drafts[0]!;
    assert.deepEqual(saved.target, { daemonId: second, projectId });
    const revision = repository.read().revision;
    assert.equal(repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).revision, revision);
    assert.equal(repository.mutate({
      kind: "putDraft", draft: { ...draft, updatedAt: 2 }, expectedRevision: saved.revision - 1,
    }).revision, revision);
    assert.throws(() => repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "stale" },
      expectedRevision: saved.revision - 1 }), /another browser/u);
    await repository.close();
    await repository.start();
    assert.deepEqual(repository.read().drafts[0]?.target, { daemonId: second, projectId });
    assert.equal(repository.read().projects.length, 1);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("each daemon's own project is a separate logical project named after its host, and keeps the approval mode on drafts", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-daemons-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  const daemonKey = ProjectIdentityKeySchema.parse("daemon");
  const daemonCatalog = (rootPath: string) => ({ data: [{
    identityKey: daemonKey, rootIdentityKeys: [daemonKey],
    project: {
      id: ProjectIdSchema.parse("daemon"), kind: "daemon" as const, name: "host", relativePath: "daemon",
      rootPath, lastCommitTimeMs: null, roots: [{ id: "daemon", isPrimary: true, name: "host", relativePath: "daemon", rootPath }],
    },
  }] });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: daemonCatalog("/desktop/ws") });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: daemonCatalog("/laptop/ws") });
    const projects = repository.read().projects;
    assert.deepEqual(projects.map(project => project.label).sort(), ["desktop", "laptop"]);
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "workstation", catalog: daemonCatalog("/desktop/ws") });
    assert.deepEqual(repository.read().projects.map(project => project.label).sort(), ["laptop", "workstation"]);

    const desktop = repository.read().locations.find(location => location.target.daemonId === first)!;
    const draft = {
      id: draftId, logicalProjectId: desktop.logicalProjectId, target: desktop.target, prompt: "check disk",
      selection: { ...selection, approvalMode: "skip" as const }, updatedAt: 1,
    };
    repository.mutate({ kind: "putDraft", draft, expectedRevision: null });
    await repository.close();
    await repository.start();
    assert.equal(repository.read().drafts[0]?.selection.approvalMode, "skip");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("only the exact revision from deleting an unlaunched draft can reopen it", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-reopen-");
  const root = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(root, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const draft = { id: draftId, logicalProjectId,
      target: { daemonId: first, projectId }, prompt: "first words", selection, updatedAt: 1 };
    const saved = repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).drafts[0]!;
    const deleted = repository.mutate({ kind: "deleteDraft", draftId, expectedRevision: saved.revision });
    assert.equal(deleted.drafts.length, 0);
    assert.throws(() => repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "new words" },
      expectedRevision: null }), /another browser/u);
    assert.throws(() => repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "new words" },
      expectedRevision: saved.revision }), /another browser/u);
    const reopened = repository.mutate({ kind: "putDraft", draft,
      expectedRevision: deleted.revision }).drafts[0]!;
    assert.equal(reopened.prompt, "first words");
    assert.equal(reopened.phase, "unsent");
    const same = repository.mutate({ kind: "putDraft", draft,
      expectedRevision: reopened.revision }).drafts[0]!;
    assert.equal(same.revision, reopened.revision);
    const deletedAgain = repository.mutate({ kind: "deleteDraft", draftId,
      expectedRevision: same.revision });
    const edited = repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "new words" },
      expectedRevision: deletedAgain.revision }).drafts[0]!;
    assert.equal(edited.prompt, "new words");
    const applied = { kind: "profile" as const, profileId: "recorded-profile", settings: selection.settings };
    const reserved = repository.mutate({
      kind: "reserveLaunch", draftId, expectedRevision: edited.revision, launchId: crypto.randomUUID(),
      selection: applied,
    }).drafts[0]!;
    assert.deepEqual(reserved.selection, applied);
    repository.mutate({ kind: "deleteDraft", draftId, expectedRevision: reserved.revision });
    assert.throws(() => repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "too late" },
      expectedRevision: repository.read().revision }), /submitting or closed/u);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("home folders survive reopen, pass a launched draft's spot to its thread, and lose a deleted draft", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-home-folders-");
  const databasePath = path.join(temporary.path, "presentation.sqlite3");
  let repository = new WorkbenchPresentationRepository({ databasePath });
  const folderId = "11111111-1111-4111-8111-111111111111";
  const homeKeys = () => repository.read().homeFolders?.map(folder => [folder.folderId, folder.keys]) ?? [];
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const draft = { id: draftId, logicalProjectId, target: { daemonId: first, projectId }, prompt: "words", selection, updatedAt: 1 };
    const saved = repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).drafts[0]!;
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: {
      kind: "group", folderId, targetKey: "thread:parent", sourceKey: `draft:${draftId}`, title: "Pair",
    } });
    const unchanged = repository.read().revision;
    repository.mutate({ kind: "editHomeFolders", expectedRevision: unchanged, edit: { kind: "leave", sourceKey: "thread:absent" } });
    assert.equal(repository.read().revision, unchanged, "an edit that changes nothing publishes no revision");
    assert.throws(() => repository.mutate({ kind: "editHomeFolders", expectedRevision: unchanged - 1, edit: { kind: "dissolve", folderId } }),
      /another browser/u);
    await repository.close();
    repository = new WorkbenchPresentationRepository({ databasePath });
    await repository.start();
    assert.deepEqual(homeKeys(), [[folderId, ["thread:parent", `draft:${draftId}`]]]);

    const launchId = crypto.randomUUID();
    repository.mutate({ kind: "reserveLaunch", draftId, expectedRevision: saved.revision, launchId, selection });
    repository.mutate({ kind: "completeLaunch", draftId, launchId, threadId: "launched" });
    assert.deepEqual(homeKeys(), [[folderId, ["thread:parent", "thread:launched"]]], "the launched thread keeps its draft's spot");
    assert.equal(repository.read().homeFolders?.[0]?.launchProjectId, logicalProjectId, "the folder's next task starts where this one did");

    const other = { ...draft, id: crypto.randomUUID() };
    const otherSaved = repository.mutate({ kind: "putDraft", draft: other, expectedRevision: null }).drafts.find(item => item.id === other.id)!;
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: { kind: "leave", sourceKey: "thread:launched" } });
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: {
      kind: "group", folderId, targetKey: "thread:parent", sourceKey: `draft:${other.id}`, title: "Pair",
    } });
    repository.mutate({ kind: "deleteDraft", draftId: other.id, expectedRevision: otherSaved.revision });
    assert.deepEqual(homeKeys(), [], "a folder a deleted draft leaves with one member dissolves");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a home layout save that takes a thread out of its folder changes both in one write", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-layout-leave-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  const homeKeys = () => repository.read().homeFolders?.map(folder => folder.keys) ?? [];
  try {
    await repository.start();
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: {
      kind: "group", folderId: crypto.randomUUID(), targetKey: "thread:one", sourceKey: "thread:two", title: "Trio",
    } });
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: {
      kind: "join", folderId: repository.read().homeFolders![0]!.folderId, sourceKey: "thread:three",
    } });
    const save = (leaveHomeFolder?: string) => repository.mutate({
      kind: "saveLayouts", expectedRevision: repository.read().revision,
      layouts: [{ scope: "home", logicalProjectId: null, members: [] }], ...leaveHomeFolder ? { leaveHomeFolder } : {},
    });
    save();
    assert.deepEqual(homeKeys(), [["thread:one", "thread:two", "thread:three"]], "a plain save keeps folders");
    save("thread:two");
    assert.deepEqual(homeKeys(), [["thread:one", "thread:three"]]);
    save("thread:three");
    assert.deepEqual(homeKeys(), [], "a folder left with one member dissolves");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a promoted thread joins its parent's folder once, stays top level without one, and stays where the user moves it after", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-promotions-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  const promote = (threadId: string, parentThreadId: string) => repository.mutate({ kind: "groupPromotedThreads", promotions: [{
    threadId: WorkbenchThreadIdSchema.parse(threadId), parentThreadId: WorkbenchThreadIdSchema.parse(parentThreadId),
  }] });
  const homeKeys = () => repository.read().homeFolders?.map(folder => folder.keys) ?? [];
  try {
    await repository.start();
    promote("loner", "parent");
    assert.deepEqual(homeKeys(), [], "a parent without a folder gets none made for it");
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: {
      kind: "group", folderId: crypto.randomUUID(), targetKey: "thread:parent", sourceKey: "thread:other", title: "Parent",
    } });
    promote("loner", "parent");
    assert.deepEqual(homeKeys(), [["thread:parent", "thread:other"]], "one seen before is never grouped later");
    promote("child", "parent");
    promote("second", "parent");
    assert.deepEqual(homeKeys(), [["thread:parent", "thread:other", "thread:child", "thread:second"]], "children join the parent's folder");
    repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: { kind: "leave", sourceKey: "thread:child" } });
    const revision = repository.read().revision;
    promote("child", "parent");
    assert.deepEqual(homeKeys(), [["thread:parent", "thread:other", "thread:second"]]);
    assert.equal(repository.read().revision, revision, "a grouped promotion is never put back");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("pinned-list folders and project folders led by a pin become pinned home folders of their pinned members", async context => {
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-pinned-folders-");
  const databasePath = path.join(temporary.path, "presentation.sqlite3");
  const logicalId = "112f7e1e-81b6-4c30-bdc0-f83475981001";
  const id = (index: number) => `112f7e1e-81b6-4c30-bdc0-f8347598${String(index).padStart(4, "0")}`;
  const [pinnedFolder, single, project, unpinnedProject] = [id(1), id(2), id(3), id(4)];
  const database = new Database(databasePath);
  try {
    database.pragma("foreign_keys = ON");
    applyWorkbenchDatabaseSchema(database, presentationSchema, { targetVersion: 11 });
    database.prepare("INSERT INTO presentation_daemons VALUES (?, ?, ?)").run(first, "desktop", 1);
    database.prepare("INSERT INTO presentation_projects VALUES (?, ?, ?)").run(logicalId, remote, "repo");
    database.prepare("INSERT INTO presentation_locations VALUES (?, ?, ?, ?, ?, ?, ?)").run(first, projectId, logicalId, remote, "repo", "C:/repo", 1);
    for (const thread of ["a", "b", "c", "d", "e", "g"]) database.prepare("INSERT INTO presentation_thread_pins VALUES (?)").run(thread);
    const folder = database.prepare("INSERT INTO presentation_folders VALUES (?, ?, ?, ?, ?, ?)");
    folder.run(pinnedFolder, "pinned", null, "Pinned pair", 0, 1);
    folder.run(single, "pinned", null, "Lonely", 1, 1);
    folder.run(project, "project", logicalId, "Project pins", 0, 1);
    folder.run(unpinnedProject, "project", logicalId, "Snoozed things", 1, 1);
    const member = database.prepare("INSERT INTO presentation_layout_members VALUES (?, ?, ?, ?, 'thread', NULL, ?, ?, ?, ?, 1)");
    let next = 10;
    const add = (scope: string, folderId: string | null, thread: string, position: number) =>
      member.run(id(next++), scope, scope === "project" ? logicalId : null, folderId, first, projectId, thread, position);
    add("pinned", pinnedFolder, "a", 0);
    add("pinned", pinnedFolder, "b", 1);
    add("pinned", null, "c", 2);
    add("pinned", single, "d", 3);
    add("project", project, "e", 0);
    add("project", project, "x", 1);
    add("project", project, "g", 2);
    add("project", unpinnedProject, "y", 3);
    add("project", unpinnedProject, "z", 4);
  } finally { database.close(); }
  const repository = new WorkbenchPresentationRepository({ databasePath });
  try {
    await repository.start();
    const snapshot = repository.read();
    assert.deepEqual(snapshot.homeFolders?.map(folder => [folder.title, folder.keys, folder.priority, folder.beforeKey]), [
      ["Pinned pair", ["thread:a", "thread:b"], "pinned", "thread:c"],
      ["Project pins", ["thread:e", "thread:g"], "pinned", null],
    ], "a project folder of unsnoozed threads just goes");
    assert.ok(!snapshot.members.some(item => item.scope === "pinned"), "the pinned list's own layout goes with its folders");
    assert.deepEqual(snapshot.members.filter(item => item.scope === "project").map(item => item.thread?.threadId), ["e", "x", "g", "y", "z"],
      "members of a folder that went keep their places");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("project folders of snoozed threads become Snoozed-section folders at their first member's home spot; others go", async context => {
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-snoozed-folders-");
  const databasePath = path.join(temporary.path, "presentation.sqlite3");
  const logicalId = "112f7e1e-81b6-4c30-bdc0-f83475982001";
  const id = (index: number) => `112f7e1e-81b6-4c30-bdc0-f8347599${String(index).padStart(4, "0")}`;
  const [later, settled, lonely] = [id(1), id(2), id(3)];
  const database = new Database(databasePath);
  try {
    database.pragma("foreign_keys = ON");
    applyWorkbenchDatabaseSchema(database, presentationSchema, { targetVersion: 13 });
    database.prepare("INSERT INTO presentation_daemons VALUES (?, ?, ?)").run(first, "desktop", 1);
    database.prepare("INSERT INTO presentation_projects VALUES (?, ?, ?)").run(logicalId, remote, "repo");
    database.prepare("INSERT INTO presentation_locations VALUES (?, ?, ?, ?, ?, ?, ?)").run(first, projectId, logicalId, remote, "repo", "C:/repo", 1);
    for (const thread of ["s0", "s1", "s2", "s3"]) {
      database.prepare("INSERT INTO presentation_thread_snoozes VALUES (?, 'needsAttention', NULL, NULL)").run(thread);
    }
    const folder = database.prepare("INSERT INTO presentation_folders VALUES (?, 'project', ?, ?, ?, 1)");
    folder.run(later, logicalId, "Later", 0);
    folder.run(settled, logicalId, "Old work", 1);
    folder.run(lonely, logicalId, "Lonely", 2);
    const member = database.prepare("INSERT INTO presentation_layout_members VALUES (?, ?, ?, ?, 'thread', NULL, ?, ?, ?, ?, 1)");
    let next = 10;
    const add = (scope: string, folderId: string | null, thread: string, position: number) =>
      member.run(id(next++), scope, scope === "project" ? logicalId : null, folderId, first, projectId, thread, position);
    add("project", later, "s2", 0);
    add("project", later, "s1", 1);
    add("project", settled, "d1", 2);
    add("project", settled, "d2", 3);
    add("project", lonely, "s3", 4);
    add("home", null, "s0", 0);
    add("home", null, "s1", 1);
    add("home", null, "s2", 2);
    add("home", null, "s3", 3);
  } finally { database.close(); }
  const repository = new WorkbenchPresentationRepository({ databasePath });
  try {
    await repository.start();
    const snapshot = repository.read();
    assert.deepEqual(snapshot.homeFolders?.map(folder => [folder.title, folder.keys, folder.priority, folder.beforeKey]), [
      ["Later", ["thread:s2", "thread:s1"], "snoozedList", "thread:s1"],
    ]);
    assert.deepEqual(snapshot.members.filter(item => item.scope === "project").map(item => item.thread?.threadId), ["s2", "s1", "d1", "d2", "s3"]);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("releasing a definitely unlaunched reservation makes the draft editable again; other launches stay untouched", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-release-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const draft = { id: draftId, logicalProjectId, target: { daemonId: first, projectId }, prompt: "use /stale", selection, updatedAt: 1 };
    const saved = repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).drafts[0]!;
    const launchId = crypto.randomUUID();
    repository.mutate({ kind: "reserveLaunch", draftId, expectedRevision: saved.revision, launchId, selection });

    repository.mutate({ kind: "releaseLaunch", draftId, launchId: crypto.randomUUID() });
    assert.equal(repository.read().drafts[0]?.phase, "submitting", "another launch cannot release this one");

    const released = repository.mutate({ kind: "releaseLaunch", draftId, launchId }).drafts[0]!;
    assert.equal(released.phase, "unsent");
    assert.equal(released.launchId, null);
    assert.equal(released.prompt, "use /stale");
    const edited = repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "fixed" }, expectedRevision: released.revision }).drafts[0]!;
    assert.equal(edited.prompt, "fixed");

    const relaunch = crypto.randomUUID();
    repository.mutate({ kind: "reserveLaunch", draftId, expectedRevision: edited.revision, launchId: relaunch, selection });
    repository.mutate({ kind: "completeLaunch", draftId, launchId: relaunch, threadId: "thread-1" });
    repository.mutate({ kind: "releaseLaunch", draftId, launchId: relaunch });
    assert.deepEqual(repository.read().drafts, [], "an accepted launch is never reopened");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("draft references persist, survive reference-blind saves, and leave with the draft at launch", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-references-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const references = [
      { kind: "feedback" as const, id: 7, daemonId: second, category: "bug" as const, title: "rg drops files",
        author: "GPT-5.5 high", thread: "Fix rg (abc) from tray", createdAt: 5, report: "report text" },
      { kind: "updateIssue" as const, text: "update broke" },
    ];
    const draft = { id: draftId, logicalProjectId, target: { daemonId: first, projectId }, prompt: "", references, selection, updatedAt: 1 };
    const saved = repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).drafts[0]!;
    assert.deepEqual(saved.references, references);
    assert.equal(repository.mutate({ kind: "putDraft", draft, expectedRevision: saved.revision }).drafts[0]!.revision, saved.revision,
      "an identical save is a no-op");

    const { references: _omitted, ...blind } = draft;
    const edited = repository.mutate({ kind: "putDraft", draft: { ...blind, prompt: "go" }, expectedRevision: saved.revision }).drafts[0]!;
    assert.deepEqual(edited.references, references, "a browser that predates references cannot erase them");
    const trimmed = repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "go", references: references.slice(1) },
      expectedRevision: edited.revision }).drafts[0]!;
    assert.deepEqual(trimmed.references, references.slice(1));

    await repository.close();
    await repository.start();
    assert.deepEqual(repository.read().drafts[0]?.references, references.slice(1));
    const launchId = crypto.randomUUID();
    const reserved = repository.mutate({ kind: "reserveLaunch", draftId, expectedRevision: trimmed.revision, launchId, selection }).drafts[0]!;
    assert.deepEqual(reserved.references, references.slice(1), "a submitting draft keeps what its launch sends");
    repository.mutate({ kind: "completeLaunch", draftId, launchId, threadId: "thread-1" });
    const database = new Database(path.join(temporary.path, "presentation.sqlite3"), { readonly: true });
    try {
      assert.equal((database.prepare("SELECT COUNT(*) AS count FROM presentation_draft_references").get() as { count: number }).count, 0);
    } finally { database.close(); }
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a renamed draft keeps its normalized title through autosaves and reopen, and only an unsent current draft renames", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-title-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const draft = { id: draftId, logicalProjectId, target: { daemonId: first, projectId }, prompt: "fix it", selection, updatedAt: 1 };
    const saved = repository.mutate({ kind: "putDraft", draft, expectedRevision: null }).drafts[0]!;
    assert.equal(saved.title, null);
    const renamed = repository.mutate({ kind: "setDraftTitle", draftId, expectedRevision: saved.revision,
      title: "  \"Login   redirect bug.\"  " }).drafts[0]!;
    assert.equal(renamed.title, "Login redirect bug");
    assert.equal(repository.mutate({ kind: "setDraftTitle", draftId, expectedRevision: renamed.revision,
      title: "Login redirect bug" }).drafts[0]!.revision, renamed.revision, "an unchanged title is a no-op");
    assert.throws(() => repository.mutate({ kind: "setDraftTitle", draftId, expectedRevision: saved.revision, title: "stale" }),
      /changed/u);
    assert.throws(() => repository.mutate({ kind: "setDraftTitle", draftId, expectedRevision: renamed.revision, title: " ... " }),
      /non-empty/u);

    const edited = repository.mutate({ kind: "putDraft", draft: { ...draft, prompt: "fix it now" },
      expectedRevision: renamed.revision }).drafts[0]!;
    assert.equal(edited.title, "Login redirect bug", "autosaves never carry or erase the title");
    await repository.close();
    await repository.start();
    assert.equal(repository.read().drafts[0]?.title, "Login redirect bug");

    const reserved = repository.mutate({ kind: "reserveLaunch", draftId, expectedRevision: edited.revision,
      launchId: crypto.randomUUID(), selection }).drafts[0]!;
    assert.throws(() => repository.mutate({ kind: "setDraftTitle", draftId, expectedRevision: reserved.revision, title: "late" }),
      /changed/u, "a submitting draft keeps the title its launch sends");
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("launch history publishes only the latest accepted receipt per folder across reopen", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-launch-history-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  context.after(async () => { await repository.close(); await temporary.dispose(); });
  await repository.start();
  repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
  repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/repo") });
  const logicalProjectId = repository.read().projects[0]!.id;
  const launch = (daemonId: typeof first) => {
    const id = crypto.randomUUID();
    const saved = repository.mutate({ kind: "putDraft", expectedRevision: null, draft: {
      id, logicalProjectId, target: { daemonId, projectId }, prompt: "private prompt", selection, updatedAt: 1,
    } }).drafts.find(draft => draft.id === id)!;
    const before = repository.read().recentLaunches;
    const launchId = crypto.randomUUID();
    const reserved = repository.mutate({ kind: "reserveLaunch", draftId: id, expectedRevision: saved.revision, launchId, selection });
    assert.deepEqual(reserved.recentLaunches, before, "submitting is not a successful creation");
    const accepted = repository.mutate({ kind: "completeLaunch", draftId: id, launchId, threadId: crypto.randomUUID() });
    assert.ok(!accepted.drafts.some(draft => draft.id === id), "accepted prompts stay out of the live draft list");
    return { logicalProjectId, target: { daemonId, projectId }, revision: accepted.revision };
  };
  assert.deepEqual(repository.read().recentLaunches, []);
  launch(first);
  const laptop = launch(second);
  const desktop = launch(first);
  const expected = [desktop, laptop];
  assert.deepEqual(repository.read().recentLaunches, expected);
  const unsent = repository.mutate({ kind: "putDraft", expectedRevision: null, draft: {
    id: crypto.randomUUID(), logicalProjectId, target: { daemonId: second, projectId },
    prompt: "not launched", selection, updatedAt: 9,
  } });
  assert.deepEqual(unsent.recentLaunches, expected, "autosaves cannot change creation recency");
  await repository.close();
  await repository.start();
  assert.deepEqual(repository.read().recentLaunches, expected);
});

test("a new task's draft joins its home folder atomically, and autosaves never put it back once it leaves", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-draft-folder-");
  const root = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(root, "presentation.sqlite3") });
  context.after(async () => {
    await repository.close(); await temporary.dispose();
  });
  await repository.start();
  repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/repo") });
  const logicalProjectId = repository.read().projects[0]!.id;
  const homeFolderId = FolderIdSchema.parse(crypto.randomUUID());
  repository.mutate({ kind: "editHomeFolders", expectedRevision: repository.read().revision, edit: {
    kind: "group", folderId: homeFolderId, targetKey: "thread:a", sourceKey: "thread:b", title: "Pair",
  } });
  const draft = { id: crypto.randomUUID(), logicalProjectId, target: { daemonId: first, projectId }, prompt: "task", selection, updatedAt: 1 };
  const draftKey = `draft:${draft.id}`;
  const before = repository.read();
  assert.throws(() => repository.mutate({ kind: "putDraft", expectedRevision: null,
    draft, placement: { homeFolderId: FolderIdSchema.parse(crypto.randomUUID()) } }), /folder/);
  assert.deepEqual(repository.read(), before);
  let result = repository.mutate({ kind: "putDraft", expectedRevision: null, draft, placement: { homeFolderId } });
  assert.deepEqual(result.homeFolders?.[0]?.keys, ["thread:a", "thread:b", draftKey]);
  const saved = result.drafts.find(item => item.id === draft.id)!;
  result = repository.mutate({ kind: "editHomeFolders", expectedRevision: result.revision, edit: { kind: "leave", sourceKey: draftKey } });
  result = repository.mutate({ kind: "putDraft", expectedRevision: saved.revision,
    draft: { ...draft, prompt: "newer content" }, placement: { homeFolderId } });
  assert.deepEqual(result.homeFolders?.[0]?.keys, ["thread:a", "thread:b"]);
  const reopened = repository.read();
  await repository.close(); await repository.start();
  assert.deepEqual(repository.read(), reopened);
});

test("draft settings and destination defaults commit together without rewriting other drafts", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-draft-defaults-");
  const root = temporary.path;
  const databasePath = path.join(root, "presentation.sqlite3");
  const repository = new WorkbenchPresentationRepository({ databasePath });
  context.after(async () => { await repository.close(); await temporary.dispose(); });
  await repository.start();
  repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/repo") });
  const logicalProjectId = repository.read().projects[0]!.id;
  const draft = { id: draftId, logicalProjectId, target: { daemonId: first, projectId },
    prompt: "first", selection, updatedAt: 1 };
  const saved = repository.mutate({ kind: "putDraft", expectedRevision: null, draft }).drafts[0]!;
  const secondId = crypto.randomUUID();
  const secondSelection = { ...selection, settings: { ...selection.settings, model: "second" } };
  let result = repository.mutate({ kind: "putDraft", expectedRevision: null,
    draft: { ...draft, id: secondId, selection: secondSelection } });
  assert.equal(result.drafts.find(item => item.id === draftId)?.selection.settings.model, "test");
  assert.equal(result.defaults[0]?.selection.settings.model, "second");
  const newer = { ...draft, selection: { ...selection, settings: { ...selection.settings, model: "newer" } } };
  result = repository.mutate({ kind: "putDraft", expectedRevision: saved.revision, draft: newer });
  assert.equal(result.defaults[0]?.selection.settings.model, "newer");
  assert.equal(result.drafts.find(item => item.id === secondId)?.selection.settings.model, "second");
  assert.throws(() => repository.mutate({ kind: "putDraft", expectedRevision: saved.revision, draft }), /another browser/);
  const before = repository.read();
  const fault = new Database(databasePath);
  try {
    fault.exec(`CREATE TRIGGER reject_default_write BEFORE UPDATE ON presentation_new_thread_defaults
      BEGIN SELECT RAISE(ABORT, 'default write failed'); END`);
    assert.throws(() => repository.mutate({ kind: "putDraft",
      expectedRevision: before.drafts.find(item => item.id === draftId)!.revision,
      draft: { ...draft, prompt: "uncommitted", selection: secondSelection } }), /default write failed/);
    assert.deepEqual(repository.read(), before);
  } finally { fault.close(); }
  await repository.close(); await repository.start();
  assert.deepEqual(repository.read(), before);
});

test("selections saved before agentSource retired keep their linked profile without diagnostics", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-legacy-selection-");
  const databasePath = path.join(temporary.path, "presentation.sqlite3");
  const diagnostics: string[] = [];
  const repository = new WorkbenchPresentationRepository({ databasePath, onDiagnostic: message => diagnostics.push(message) });
  context.after(async () => { await repository.close(); await temporary.dispose(); });
  await repository.start();
  repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/repo") });
  const logicalProjectId = repository.read().projects[0]!.id;
  repository.mutate({ kind: "putDraft", expectedRevision: null,
    draft: { id: draftId, logicalProjectId, target: { daemonId: first, projectId }, prompt: "legacy", selection, updatedAt: 1 } });
  const legacy = JSON.stringify({
    kind: "profile", profileId: "linked-profile",
    settings: { ...selection.settings, agentPath: "library:agents/lily.md", agentSource: "library" },
  });
  const database = new Database(databasePath);
  try {
    database.prepare("UPDATE presentation_drafts SET selection_json = ?").run(legacy);
    database.prepare("UPDATE presentation_new_thread_defaults SET selection_json = ?").run(legacy);
    database.prepare("UPDATE presentation_metadata SET revision = revision + 1").run();
  } finally { database.close(); }
  const snapshot = repository.read();
  for (const read of [snapshot.drafts[0]!.selection, snapshot.defaults[0]!.selection]) {
    assert.equal(read.kind, "profile");
    assert.equal(read.kind === "profile" ? read.profileId : null, "linked-profile");
    assert.equal(read.settings.agentPath, "library:agents/lily.md");
  }
  assert.deepEqual(diagnostics, []);
});

test("equal path identities share one project without losing concrete daemon targets", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-path-");
  const root = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(root, "presentation.sqlite3") });
  const identityKey = ProjectIdentityKeySchema.parse("local://C:/repo/.git");
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop",
      catalog: catalog("C:/repo", identityKey) });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop",
      catalog: catalog("C:/repo", identityKey) });
    const snapshot = repository.read();
    assert.equal(snapshot.projects.length, 1);
    assert.equal(snapshot.projects[0]?.matchKey, identityKey);
    assert.deepEqual(snapshot.locations.map(location => location.target.daemonId), [first, second]);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("v1 path duplicates converge transactionally without losing saved owners or layout order", async context => {
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-v1-");
  const root = temporary.path;
  const databasePath = path.join(root, "presentation.sqlite3");
  const oldIds = [
    "112f7e1e-81b6-4c30-bdc0-f83475981001",
    "a12f7e1e-81b6-4c30-bdc0-f83475981002",
  ] as const;
  const orphanId = "b12f7e1e-81b6-4c30-bdc0-f83475981003";
  const folderIds = [
    "112f7e1e-81b6-4c30-bdc0-f83475982001",
    "a12f7e1e-81b6-4c30-bdc0-f83475982002",
  ] as const;
  const memberIds = [
    "112f7e1e-81b6-4c30-bdc0-f83475983001",
    "a12f7e1e-81b6-4c30-bdc0-f83475983002",
  ] as const;
  const savedDraftIds = [
    "112f7e1e-81b6-4c30-bdc0-f83475984001",
    "a12f7e1e-81b6-4c30-bdc0-f83475984002",
  ] as const;
  const database = new Database(databasePath);
  try {
    database.pragma("foreign_keys = ON");
    applyWorkbenchDatabaseSchema(database, presentationSchema, { targetVersion: 1 });
    const identity = "local://C:/repo/.git";
    const daemons = [first, second] as const;
    for (const [index, daemonId] of daemons.entries()) {
      const logicalId = oldIds[index]!;
      database.prepare("INSERT INTO presentation_daemons VALUES (?, ?, ?)").run(daemonId, `host-${index}`, 1);
      database.prepare("INSERT INTO presentation_projects VALUES (?, ?, ?)").run(
        logicalId, `${daemonId}:${identity}`, "C:/repo");
      database.prepare("INSERT INTO presentation_locations VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        daemonId, projectId, logicalId, identity, "repo", "C:/repo", 1);
      database.prepare("INSERT INTO presentation_drafts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        savedDraftIds[index], logicalId, daemonId, projectId, "saved", JSON.stringify(selection),
        index === 0 ? "unsent" : "accepted", null, index === 0 ? null : "thread-second", 1, 1);
      database.prepare("INSERT INTO presentation_folders VALUES (?, ?, ?, ?, ?, ?)").run(
        folderIds[index], "project", logicalId, `folder-${index}`, index === 0 ? 1 : 0, 1);
      database.prepare("INSERT INTO presentation_layout_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        memberIds[index], "project", logicalId, folderIds[index], "thread", null,
        daemonId, projectId, `thread-${index}`, index === 0 ? 1 : 0, 1);
      database.prepare("INSERT INTO presentation_import_receipts VALUES (?, ?, ?, ?, ?)").run(
        daemonId, "layout", `source-${index}`, logicalId, 1);
    }
    database.prepare("INSERT INTO presentation_projects VALUES (?, ?, ?)").run(
      orphanId, `612902c0-9512-40be-bb06-c65d86ef2029:${identity}`, "orphan");
  } finally {
    database.close();
  }
  const repository = new WorkbenchPresentationRepository({ databasePath });
  try {
    await repository.start();
    const backupDirectory = path.join(root, "backups", "presentation.sqlite3");
    const backups = await fs.readdir(backupDirectory);
    assert.equal(backups.length, 1);
    const backup = new Database(path.join(backupDirectory, backups[0]!), { readonly: true });
    try {
      assert.equal(backup.pragma("user_version", { simple: true }), 1);
      assert.equal((backup.prepare("SELECT count(*) FROM presentation_projects").pluck().get() as number), 3);
    } finally {
      backup.close();
    }
    const snapshot = repository.read();
    assert.deepEqual(snapshot.projects.map(project => [project.id, project.matchKey]), [[oldIds[0], "local://C:/repo/.git"]]);
    assert.deepEqual(snapshot.locations.map(location => location.logicalProjectId), [oldIds[0], oldIds[0]]);
    const upgraded = new Database(databasePath, { readonly: true });
    try {
      for (const table of ["presentation_drafts", "presentation_layout_members"]) {
        assert.deepEqual((upgraded.prepare(`SELECT DISTINCT logical_project_id FROM ${table}`).all() as
          Array<{ logical_project_id: string }>).map(row => row.logical_project_id), [oldIds[0]]);
      }
      assert.deepEqual((upgraded.prepare("SELECT target_id FROM presentation_import_receipts ORDER BY daemon_id")
        .all() as Array<{ target_id: string }>).map(row => row.target_id), [oldIds[0], oldIds[0]]);
      assert.deepEqual(snapshot.members.map(member => member.id), memberIds);
      assert.deepEqual(snapshot.members.map(member => member.position), [0, 1]);
    } finally {
      upgraded.close();
    }
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("incomplete imported attachments stay hidden and receipt blocks resurrection after deletion", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-import-");
  const root = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(root, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const content = Buffer.from("image-bytes");
    const contentHash = createHash("sha256").update(content).digest("hex");
    const draft = { id: draftId, logicalProjectId,
      target: { daemonId: first, projectId }, prompt: "attached", selection, updatedAt: 1 };
    const staged = { kind: "importDraft" as const, daemonId: first, sourceId: "old-draft",
      sourceRevision: 3, draft, pinned: false, snoozed: false,
      attachments: [{ id: "old-image", mediaType: "image/png", contentHash }] };
    repository.mutate(staged);
    assert.equal(repository.read().drafts.length, 0);
    assert.deepEqual(repository.readImportReceipts(first, [
      { kind: "draft", sourceId: "old-draft" },
    ]), [], "a staged draft is not an accepted import");
    assert.deepEqual(repository.read().sourceMappings, [{
      daemonId: first, sourceKind: "draft", sourceId: "old-draft", targetId: draftId, sourceRevision: 3,
    }]);
    assert.throws(() => repository.mutate({ kind: "finishImportDraft", daemonId: first,
      sourceId: "old-draft", sourceRevision: 3, draftId }), /incomplete/u);
    repository.putAttachmentChunk(draftId, "old-image", 0, content);
    repository.completeAttachment(draftId, "old-image", { kind: "image", count: 1, mediaType: "image/png", hash: contentHash });
    repository.mutate({ kind: "finishImportDraft", daemonId: first,
      sourceId: "old-draft", sourceRevision: 3, draftId });
    const imported = repository.read().drafts[0]!;
    const attachment = imported.attachments[0];
    assert.equal(attachment && "contentHash" in attachment ? attachment.contentHash : null, contentHash);
    assert.deepEqual(repository.readImportReceipts(first, [{ kind: "draft", sourceId: "old-draft" }]),
      [{ kind: "draft", sourceId: "old-draft" }]);
    repository.mutate({ kind: "deleteDraft", draftId, expectedRevision: imported.revision });
    repository.mutate(staged);
    assert.equal(repository.read().drafts.length, 0);
    repository.mutate({ ...staged, sourceRevision: 5 });
    assert.deepEqual(repository.read().divergences.map(item => ({
      sourceId: item.sourceId, importedRevision: item.importedRevision, latestRevision: item.latestRevision,
    })), [{ sourceId: "old-draft", importedRevision: 3, latestRevision: 5 }]);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("equal legacy draft ids from two daemons map to independent app owners", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-sources-");
  const root = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(root, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/repo") });
    const logicalProjectId = repository.read().projects[0]!.id;
    const targets = [
      { daemonId: first, draftId },
      { daemonId: second, draftId: "13505db0-03ed-4961-9c8c-a8b7e12a9748" },
    ] as const;
    for (const item of targets) {
      repository.mutate({
        kind: "importDraft", daemonId: item.daemonId, sourceId: "same-draft", sourceRevision: 1,
        draft: { id: item.draftId, logicalProjectId,
          target: { daemonId: item.daemonId, projectId }, prompt: "retained", selection, updatedAt: 1 },
        pinned: false, snoozed: false,
        attachments: [],
      });
      if (item.daemonId === first) {
        assert.throws(() => repository.mutate({
          kind: "importDraft", daemonId: item.daemonId, sourceId: "same-draft", sourceRevision: 2,
          draft: { id: item.draftId, logicalProjectId,
            target: { daemonId: item.daemonId, projectId }, prompt: "retained", selection, updatedAt: 1 },
          pinned: false, snoozed: false,
          attachments: [],
        }), /revision/u);
      }
      repository.mutate({ kind: "finishImportDraft", daemonId: item.daemonId,
        sourceId: "same-draft", sourceRevision: 1, draftId: item.draftId });
    }
    assert.deepEqual(repository.read().drafts.map(draft => draft.id).sort(), targets.map(item => item.draftId).sort());
    assert.equal(repository.read().sourceMappings.length, 2);
    await repository.close();
    await repository.start();
    assert.equal(repository.read().sourceMappings.length, 2);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a folder re-keyed to a new identity carries its old project's history and layout, then the empty shell goes", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-rekey-");
  const databasePath = path.join(temporary.path, "presentation.sqlite3");
  const repository = new WorkbenchPresentationRepository({ databasePath });
  const local = ProjectIdentityKeySchema.parse("local://c:/repo/.git");
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo", local) });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/repo", local) });
    const shell = repository.read().projects[0]!.id;
    const desktop = { daemonId: first, projectId };
    const laptop = { daemonId: second, projectId };
    const saved = repository.mutate({ kind: "putDraft", expectedRevision: null, draft: {
      id: draftId, logicalProjectId: shell, target: desktop, prompt: "history", selection, updatedAt: 1 } }).drafts[0]!;
    repository.mutate({ kind: "deleteDraft", draftId, expectedRevision: saved.revision });
    repository.mutate({ kind: "setLocationsHidden", logicalProjectId: shell, targets: [laptop], hidden: true });
    repository.mutate({ kind: "saveLayout", scope: "project", logicalProjectId: shell,
      expectedRevision: repository.read().revision,
      members: [{ id: "0f7f6f1e-81b6-4c30-bdc0-f83475983001", scope: "project", logicalProjectId: shell,
        position: 0, kind: "thread", draftId: null, thread: { location: desktop, threadId: "thread" } }] });

    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/desktop/repo") });
    const successor = repository.read().projects.find(project => project.matchKey === remote)!.id;
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop", catalog: catalog("/laptop/repo") });

    const snapshot = repository.read();
    assert.deepEqual(snapshot.projects.map(project => project.id), [successor]);
    assert.deepEqual(snapshot.hiddenLocations, [{ logicalProjectId: successor, target: laptop }]);
    assert.deepEqual(snapshot.members.map(member => member.logicalProjectId), [successor]);
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.deepEqual(database.prepare("SELECT logical_project_id, phase FROM presentation_drafts").all(),
        [{ logical_project_id: successor, phase: "deleted" }]);
    } finally { database.close(); }
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a re-keyed project nothing else refers to is simply removed", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-rekey-empty-");
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(temporary.path, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop",
      catalog: catalog("/repo", ProjectIdentityKeySchema.parse("local://c:/repo/.git")) });
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/repo") });
    assert.deepEqual(repository.read().projects.map(project => project.matchKey), [remote]);
    assert.deepEqual(repository.readProjectIds(), repository.read().projects.map(project => project.id));
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});

test("a project layout cannot borrow another project's draft or thread target", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-presentation-layout-owner-");
  const root = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(root, "presentation.sqlite3") });
  try {
    await repository.start();
    repository.mutate({ kind: "registerLocations", daemonId: first, hostname: "desktop", catalog: catalog("/first") });
    repository.mutate({ kind: "registerLocations", daemonId: second, hostname: "laptop",
      catalog: catalog("/second", ProjectIdentityKeySchema.parse("remote://example.test/other/repo")) });
    const locations = repository.read().locations;
    const firstProject = locations.find(location => location.target.daemonId === first)!.logicalProjectId;
    const secondProject = locations.find(location => location.target.daemonId === second)!.logicalProjectId;
    repository.mutate({ kind: "putDraft", expectedRevision: null,
      draft: { id: draftId, logicalProjectId: firstProject,
        target: { daemonId: first, projectId }, prompt: "first", selection, updatedAt: 1 } });
    const base = { kind: "saveLayout" as const, scope: "project" as const,
      logicalProjectId: secondProject };
    const member = { id: "8308b08c-01a7-42f5-a878-329552a16773",
      scope: "project" as const, logicalProjectId: secondProject, position: 0 };
    assert.throws(() => repository.mutate({ ...base, expectedRevision: repository.read().revision,
      members: [{ ...member, kind: "draft", draftId, thread: null }] }), /another project/u);
    assert.throws(() => repository.mutate({ ...base, expectedRevision: repository.read().revision,
      members: [{ ...member, kind: "thread", draftId: null,
        thread: { location: { daemonId: first, projectId }, threadId: "thread" } }] }), /another project/u);
    assert.equal(repository.read().members.length, 0);
  } finally {
    await repository.close();
    await temporary.dispose();
  }
});
