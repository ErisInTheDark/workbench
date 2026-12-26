/*
 * Exports:
 * - No production exports; tests protect project-file conflict, mutation, forced creation, and containment behavior.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";

import WorkbenchProjectFileController from "./WorkbenchProjectFileController.ts";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import type { ProjectFileSnapshot } from "workbench-shared/workbench/project/project-file";

const observedFile = (content: string): ProjectFileSnapshot => ({
  content, headContent: null, mtimeMs: 1, path: "note.md", projectId: "project",
  updatedAt: new Date(1).toISOString(), changeSummary: null,
});

test("file observations in plain folders survive atomic replacements", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("observed-plain-file-");
  const root = temporary.path;
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  context.after(() => {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  });
  await fs.writeFile(path.join(root, "note.md"), "plain folder");
  const project = {
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    kind: "git" as const, root, rootPath: root,
    roots: [{ id: "project", name: "project", root, rootPath: root }],
  };
  const owner = new WorkbenchProjectFileController(
    { resolveProjectById: async () => project },
    { refreshAfterFileMutation: async () => ({ changes: {} }) },
  );
  context.after(async () => { owner.dispose(); await temporary.dispose(); });
  const ready = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();
  const updated = Promise.withResolvers<void>();
  const handle = owner.observe("project", "note.md", () => {
    if (handle.read().data) ready.resolve();
    if (handle.read().data?.content === "replacement") replaced.resolve();
    if (handle.read().data?.content === "after replacement") updated.resolve();
  });
  await ready.promise;
  assert.equal(handle.read().data?.content, "plain folder");
  assert.equal(handle.read().phase, "current");
  await fs.writeFile(path.join(root, "replacement.md"), "replacement");
  await fs.rename(path.join(root, "replacement.md"), path.join(root, "note.md"));
  await replaced.promise;
  await fs.writeFile(path.join(root, "note.md"), "after replacement");
  await updated.promise;
  assert.equal(handle.read().phase, "current");
});

test("file observation shares demand and fences reads finishing after the last release", async () => {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<ProjectFileSnapshot>();
  let watches = 0;
  let stops = 0;
  let publications = 0;
  const owner = new WorkbenchProjectFileController(
    { resolveProjectById: async () => { throw new Error("Injected observation owns its IO."); } },
    { refreshAfterFileMutation: async () => ({ changes: {} }) },
    {
      watch: async () => { watches++; return () => { stops++; }; },
      read: async () => { started.resolve(); return pending.promise; },
    },
  );
  const listener = () => { publications++; };
  const first = owner.observe("project", "note.md", listener);
  const second = owner.observe("project", "note.md", listener);
  await started.promise;
  assert.equal(watches, 1);
  first.release();
  assert.equal(stops, 0);
  second.release();
  assert.equal(stops, 1);
  pending.resolve(observedFile("late"));
  await pending.promise;
  assert.equal(publications, 0);
  assert.equal(first.read().data, null);
  owner.dispose();
});

test("file changes during a read coalesce and publish only the final read", async () => {
  const starts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const reads: Array<ReturnType<typeof Promise.withResolvers<ProjectFileSnapshot>>> = [];
  let changed = () => {};
  const publications: string[] = [];
  const published = Promise.withResolvers<void>();
  const owner = new WorkbenchProjectFileController(
    { resolveProjectById: async () => { throw new Error("Injected observation owns its IO."); } },
    { refreshAfterFileMutation: async () => ({ changes: {} }) },
    {
      watch: async (_project, _path, notify) => { changed = notify; return () => {}; },
      read: () => {
        const pending = Promise.withResolvers<ProjectFileSnapshot>();
        reads.push(pending);
        starts[reads.length - 1]!.resolve();
        return pending.promise;
      },
    },
  );
  const handle = owner.observe("project", "note.md", () => {
    publications.push(handle.read().data?.content ?? "");
    published.resolve();
  });
  await starts[0]!.promise;
  changed();
  changed();
  reads[0]!.resolve(observedFile("superseded"));
  await starts[1]!.promise;
  assert.deepEqual(publications, []);
  reads[1]!.resolve(observedFile("latest"));
  await published.promise;
  assert.deepEqual(publications, ["latest"]);
  assert.equal(reads.length, 2);
  handle.release();
  owner.dispose();
});

test("file writes preserve mtime conflicts and refresh snapshots only after mutation", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-file-");
  const root = temporary.path;
  const filePath = path.join(root, "note.md");
  await fs.writeFile(filePath, "before", "utf8");
  const project = {
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    kind: "git" as const,
    root,
    rootPath: root,
    roots: [{ id: "project", name: "project", root, rootPath: root }],
  };
  let refreshes = 0;
  const controller = new WorkbenchProjectFileController(
    { resolveProjectById: async () => project },
    {
      refreshAfterFileMutation: async () => {
        refreshes += 1;
        return { changes: {} };
      },
    },
  );
  try {
    const mtimeMs = Math.trunc((await fs.stat(filePath)).mtimeMs);
    const conflict = await controller.write({
      content: "blocked",
      expectedMtimeMs: mtimeMs - 1,
      path: "note.md",
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
      resetToHead: false,
    });
    assert.equal("error" in conflict, true);
    assert.equal(await fs.readFile(filePath, "utf8"), "before");
    assert.equal(refreshes, 0);

    const saved = await controller.write({
      content: "after",
      expectedMtimeMs: mtimeMs,
      path: "note.md",
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
      resetToHead: false,
    });
    assert.equal("changes" in saved, true);
    assert.equal(await fs.readFile(filePath, "utf8"), "after");
    assert.equal(refreshes, 1);

    await assert.rejects(
      controller.write({
        content: "escape",
        expectedMtimeMs: 0,
        force: true,
        path: "../outside.md",
        projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
        resetToHead: false,
      }),
      /outside the project (?:root|workspace)/u,
    );

    const write = (relative: string, force: boolean) => controller.write({
      content: "<svg/>", expectedMtimeMs: 0, force, path: relative,
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), resetToHead: false,
    });
    await assert.rejects(write("icon.svg", false), /ENOENT/u);
    assert.equal("changes" in await write("icon.svg", true), true);
    assert.equal(await fs.readFile(path.join(root, "icon.svg"), "utf8"), "<svg/>");
    assert.equal("changes" in await write("notes.ts", true), true);
    await fs.writeFile(path.join(root, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await assert.rejects(write("image.png", true), /isn't a text file/u);
    assert.deepEqual([...await fs.readFile(path.join(root, "image.png"))], [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
  } finally {
    await temporary.dispose();
  }
});

test("reads open any text file and refuse files that are not text", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-text-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const project = { id: projectId, kind: "git" as const, root, rootPath: root, roots: [{ id: "project", name: "project", root, rootPath: root }] };
  const controller = new WorkbenchProjectFileController(
    { resolveProjectById: async () => project },
    { refreshAfterFileMutation: async () => ({ changes: {} }) },
  );
  await fs.writeFile(path.join(root, "main.ts"), "export const ready = true;\n");
  await fs.writeFile(path.join(root, "blob.bin"), Buffer.from([0x61, 0x00, 0x62]));
  await fs.writeFile(path.join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.equal((await controller.read({ path: "main.ts", projectId })).content, "export const ready = true;\n");
  await assert.rejects(controller.read({ path: "blob.bin", projectId }), /isn't a text file/u);
  await assert.rejects(controller.read({ path: "latin1.txt", projectId }), /isn't a text file/u);
});

test("files read as LF and save in the line ending they already have", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-eol-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const project = { id: projectId, kind: "git" as const, root, rootPath: root, roots: [{ id: "project", name: "project", root, rootPath: root }] };
  const controller = new WorkbenchProjectFileController(
    { resolveProjectById: async () => project },
    { refreshAfterFileMutation: async () => ({ changes: {} }) },
  );
  const save = async (relative: string, content: string) => {
    const before = await fs.stat(path.join(root, relative)).catch(() => null);
    await controller.write({
      content, expectedMtimeMs: before ? before.mtimeMs : 0, force: !before, path: relative, projectId, resetToHead: false,
    });
    return fs.readFile(path.join(root, relative), "utf8");
  };
  await fs.writeFile(path.join(root, "windows.ts"), "one\r\ntwo\r\n");
  await fs.writeFile(path.join(root, "unix.ts"), "one\ntwo\n");
  assert.equal((await controller.read({ path: "windows.ts", projectId })).content, "one\ntwo\n");
  assert.equal(await save("windows.ts", "one\ntwo\nthree\n"), "one\r\ntwo\r\nthree\r\n");
  assert.equal(await save("unix.ts", "one\r\nthree\n"), "one\nthree\n");
  assert.equal(await save("new.ts", "a\r\nb\n"), "a\nb\n");
});

test("project images serve their disk bytes, and a file with no HEAD version is not found", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-image-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  context.after(() => {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  });
  const project = {
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    kind: "git" as const, root, rootPath: root, roots: [{ id: "project", name: "project", root, rootPath: root }],
  };
  const controller = new WorkbenchProjectFileController(
    { resolveProjectById: async () => project },
    { refreshAfterFileMutation: async () => ({ changes: {} }) },
  );
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
  await fs.writeFile(path.join(root, "icon.png"), bytes);
  const serve = async (query: string) => {
    let status = 0;
    const chunks: Buffer[] = [];
    const response = {
      writeHead: (code: number) => { status = code; },
      end: (body: Buffer | string) => { chunks.push(Buffer.from(body)); },
    } as unknown as import("node:http").ServerResponse;
    await controller.handleImageHttpRequest({ url: `/daemon/project-image?projectId=project&${query}` } as import("node:http").IncomingMessage, response);
    return { status, body: Buffer.concat(chunks) };
  };
  const disk = await serve("path=icon.png");
  assert.equal(disk.status, 200);
  assert.deepEqual([...disk.body], [...bytes]);
  assert.equal((await serve("path=icon.png&version=head")).status, 404);
  assert.equal((await serve("path=notes.ts")).status, 400);
});
