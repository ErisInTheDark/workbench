/*
 * Exports: none. Tests protect subagent-controller request draining during reload, the user's promote route, and forwarded fences.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import * as identitySchemas from "workbench-shared/workbench/identity";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import { subagentIdentity } from "workbench-shared/workbench/thread/subagent-identity";
import type { RemoteCall } from "workbench-shared/workbench/network/network-remote-calls";
import WorkbenchRemoteSubagents from "./WorkbenchRemoteSubagents";
import WorkbenchSubagentController, { type WorkbenchSubagentControllerOptions } from "./WorkbenchSubagentController";

const projectId = identitySchemas.ProjectIdSchema.parse("project");
const noShellPolicy = { readShellPolicy: async () => [], writeShellPolicy: async () => {} };
const noInbox: WorkbenchSubagentControllerOptions["inbox"] = { agentTurn: async () => { throw new Error("No agent message is sent."); } };

test("subagent disposal drains admitted requests and rejects new admission", async () => {
  let entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const controller = new WorkbenchSubagentController({
    provider: () => { throw new Error("Profiles do not call providers."); },
    inbox: noInbox,
    stopThread: async () => { throw new Error("Profiles do not stop threads."); },
    onRelationshipCommitted: async () => {},
    identities: {
      resolve: async () => { throw new Error("Profiles do not resolve thread identities."); },
      knownThread: () => { throw new Error("Profiles do not resolve thread identities."); },
      provider: () => { throw new Error("Profiles do not resolve thread providers."); },
    },
    publicThreadId: async () => { throw new Error("Profiles do not publish thread identities."); },
    profileStore: {
      read: async () => { entered(); await gate; return { profiles: [] }; },
      mutate: async () => { throw new Error("unexpected mutation"); },
    },
    resolveProjectFromCwd: async () => ({
      cwd: "C:/repo",
      project: { id: projectId, kind: "git", root: "C:/repo", rootPath: "C:/repo", roots: [] },
      root: { id: "root", name: "repo", root: "C:/repo", rootPath: "C:/repo" },
    }),
    subagentStore: {
      getOwnedMany: async () => [],
      list: async () => ({ nextCursor: null, subagents: [] }),
      remove: async () => {},
      replace: async () => {},
      reserve: async record => ({ ...record, directSubagentIndex: 0 }),
      ...noShellPolicy,
    },
  });
  try {
    const request = controller.handleRequest({ id: 1, method: "workbench/subagent/profiles", params: { cwd: "C:/repo" } });
    await reading;
    let disposed = false;
    const disposal = controller.dispose().then(() => { disposed = true; });
    const rejected = await controller.handleRequest({ id: 2, method: "workbench/subagent/profiles", params: { cwd: "C:/repo" } });
    assert.match(rejected.error?.message ?? "", /draining/u);
    assert.equal(disposed, false);
    release();
    assert.equal((await request).error, undefined);
    await disposal;
  } finally {
    release();
    await controller.dispose();
  }
});

test("the user promotes only forwarded children not running a slice; promotion ends the relationship and tells the parent", async () => {
  const parentThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("parent");
  const child = (name: string): WorkbenchSubagentRelationship => ({
    createdAt: 1, updatedAt: 1, cwd: "C:/repo", directSubagentIndex: 0, name, parentThreadId, projectId,
    threadId: identitySchemas.WorkbenchThreadIdSchema.parse(name), profileId: "profile", profileName: "profile", title: name,
  });
  const children = [child("mira"), child("managed"), child("slice"), child("broken")];
  const removed: string[] = [];
  const promoted: string[] = [];
  const notices: string[] = [];
  const ended: string[] = [];
  const elsewhere = { parentDaemonId: "daemon-b", parentHostname: "tower" };
  const remote = {
    endForPromotion: async (entry: { name: string }) => {
      if (entry.name === "unreachable") throw new Error("Its daemon is out of reach.");
      ended.push(entry.name);
    },
  };
  const controller = new WorkbenchSubagentController({
    provider: () => { throw new Error("No provider turn is needed."); },
    inbox: noInbox,
    stopThread: async () => { throw new Error("No thread stop is needed."); },
    onRelationshipCommitted: async () => {},
    identities: {
      knownThread: (threadId: string) => ({ threadId }) as never,
      provider: () => "codex" as const,
      resolve: async ({ threadId }: { threadId: string }) => ({ threadId }) as never,
    },
    publicThreadId: async threadId => identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => { throw new Error("Unexpected profile mutation."); } },
    resolveProjectFromCwd: async () => ({
      cwd: "C:/repo",
      project: { id: projectId, kind: "git", root: "C:/repo", rootPath: "C:/repo", roots: [] },
      root: { id: "root", name: "repo", root: "C:/repo", rootPath: "C:/repo" },
    }),
    subagentStore: {
      getOwnedMany: async (_parent, _project, ids) => children.filter(record => ids.includes(record.threadId)),
      list: async () => ({ nextCursor: null, subagents: children }),
      remove: async (_parent, threadId) => { removed.push(threadId); },
      replace: async () => {}, reserve: async record => ({ ...record, directSubagentIndex: 0 }),
      ...noShellPolicy,
    },
    threadState: {
      getEntry: async (_project, threadId) => ({
        entryKind: "subagent", threadId, parentThreadId, name: threadId, forwarded: threadId !== "managed",
        lifecycle: { kind: "completed", settled: false },
        ...threadId === "remote" || threadId === "unreachable" ? elsewhere : {},
      }) as never,
      mutate: async () => ({ accepted: true }),
      subscribe: () => () => {},
    },
    taskSlices: () => ({ wait: async () => { throw new Error("No slice wait."); }, sealedRun: async (_parent, threadId) => threadId === "slice" }),
    noticeParent: (_parent, text) => { notices.push(text); },
    promoteThread: async threadId => {
      if (threadId === "broken") throw new Error("only an unsettled subagent can be promoted.");
      promoted.push(threadId);
    },
    remote: remote as never,
  });
  const id = identitySchemas.WorkbenchThreadIdSchema.parse;
  try {
    await controller.promoteForUser(projectId, id("mira"));
    assert.deepEqual(promoted, ["mira"]);
    assert.deepEqual(removed, ["mira"]);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /promoted your forwarded subagent mira/u);
    await assert.rejects(controller.promoteForUser(projectId, id("managed")), /Only forwarded subagents/u);
    await assert.rejects(controller.promoteForUser(projectId, id("slice")), /task slice/u);
    await assert.rejects(controller.promoteForUser(projectId, id("broken")), /only an unsettled/u);
    assert.deepEqual(removed, ["mira"], "a failed or refused promotion keeps the relationship");
    assert.equal(notices.length, 1);

    await controller.promoteForUser(projectId, id("remote"));
    assert.deepEqual(ended, ["remote"], "a parent elsewhere ends the relationship on its own daemon");
    assert.equal(promoted.at(-1), "remote");
    assert.deepEqual(removed, ["mira"], "this daemon holds no record of a parent elsewhere");
    await assert.rejects(controller.promoteForUser(projectId, id("unreachable")), /out of reach/u);
    assert.equal(promoted.includes("unreachable"), false, "a parent's daemon that cannot end the relationship leaves the child as it was");
    const tool = await controller.handleRequest({ id: 1, method: "workbench/subagent/promote", params: {
      cwd: "C:/repo", callerThreadId: "parent", threadIds: ["mira"],
    } });
    assert.match(tool.error?.message ?? "", /Unsupported/u, "parents no longer promote");
  } finally { await controller.dispose(); }
});

test("taking back a promoted child relinks it under its parent and tells the parent", async () => {
  const parentThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("parent");
  const childThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("mira");
  const sibling = (name: string, threadId: string): WorkbenchSubagentRelationship => ({
    createdAt: 1, updatedAt: 1, cwd: "C:/repo", directSubagentIndex: 0, name, parentThreadId, projectId,
    threadId: identitySchemas.WorkbenchThreadIdSchema.parse(threadId), profileId: "profile", profileName: "profile", title: name,
  });
  let relationships: WorkbenchSubagentRelationship[] = [];
  let entries: Record<string, object> = {};
  const replaced: WorkbenchSubagentRelationship[] = [];
  const committed: string[] = [];
  const messages: Array<{ threadId: string; senderThreadId: string }> = [];
  const controller = new WorkbenchSubagentController({
    provider: () => { throw new Error("Take back reaches its parent through the inbox."); },
    inbox: { agentTurn: async (threadId, { message }) => {
      messages.push({ threadId, senderThreadId: message.senderThreadId });
      return { kind: "started", turnId: "turn" };
    } },
    stopThread: async () => { throw new Error("No thread stop is needed."); },
    onRelationshipCommitted: async record => { committed.push(record.threadId); },
    identities: {
      knownThread: (threadId: string) => ({ threadId }) as never,
      provider: () => "codex" as const,
      resolve: async ({ threadId }: { threadId: string }) => ({ threadId, projectId, bindings: [{ harness: "codex" }] }) as never,
    },
    publicThreadId: async threadId => identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => { throw new Error("Unexpected profile mutation."); } },
    resolveProjectFromCwd: async () => { throw new Error("Take back is not an agent call."); },
    subagentStore: {
      getOwnedMany: async () => [],
      list: async ({ parentThreadId: parent }: { parentThreadId?: string | null }) => ({
        nextCursor: null, subagents: relationships.filter(record => !parent || record.parentThreadId === parent),
      }),
      remove: async () => {},
      replace: async (_parent, _reservation, record) => { replaced.push(record); },
      reserve: async record => ({ ...record, directSubagentIndex: 3 }),
      ...noShellPolicy,
    },
    threadState: {
      getEntry: async (_project: string, threadId: string) => entries[threadId] ?? null,
    } as never,
  });
  const topLevel = { entryKind: "thread", title: "Fix tooltip z-order", lifecycle: { settled: false }, metadata: { archived: false } };
  const takeBack = () => controller.takeBack({ cwd: "C:/repo", name: "Mira", parentThreadId, childThreadId, projectId });
  try {
    entries = { parent: { ...topLevel, title: "Parent" }, mira: topLevel };
    relationships = [sibling("Mira", "other-mira")];
    entries["other-mira"] = { entryKind: "subagent", lifecycle: { settled: false } };
    await assert.rejects(takeBack(), /already owns the name Mira/u);

    const remoteMira = (settledAt: number | null) => ({
      ...sibling("Mira", "remote-mira"), location: { daemonId: identitySchemas.DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222"), hostname: "far", projectId, settledAt },
    });
    relationships = [remoteMira(null)];
    await assert.rejects(takeBack(), /already owns the name Mira/u);
    relationships = [sibling("Mira", "other-mira"), remoteMira(5)];
    entries["other-mira"] = { entryKind: "subagent", lifecycle: { settled: true } };
    await takeBack();
    assert.deepEqual(replaced.map(({ threadId, name, parentThreadId: parent, directSubagentIndex }) => ({ threadId, name, parent, directSubagentIndex })),
      [{ threadId: childThreadId, name: "Mira", parent: parentThreadId, directSubagentIndex: 3 }]);
    assert.deepEqual(committed, [childThreadId]);
    assert.deepEqual(messages, [{ threadId: parentThreadId, senderThreadId: childThreadId }]);

    entries.mira = { entryKind: "subagent", lifecycle: { settled: false } };
    await assert.rejects(takeBack(), /not a sidebar thread/u);
    entries.mira = { ...topLevel, lifecycle: { settled: true } };
    await assert.rejects(takeBack(), /settled/u);
    entries.mira = topLevel;
    relationships = [];
    // The parent's role, not its relationship row, decides: a managed subagent holds no children, a forwarded one may.
    entries.parent = { entryKind: "subagent", forwarded: false, title: "Parent", lifecycle: { settled: false } };
    await assert.rejects(takeBack(), /subagents can't have their own/u);
    assert.equal(replaced.length, 1);
    entries.parent = { ...entries.parent, forwarded: true };
    await takeBack();
    assert.equal(replaced.length, 2);
  } finally { await controller.dispose(); }
});

function crossTakeBackFixture(options: { childProjectId: string | null; family?: (call: RemoteCall) => Promise<unknown> }) {
  const self = identitySchemas.DaemonIdSchema.parse("11111111-1111-4111-8111-111111111111");
  const far = identitySchemas.DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
  const parentThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("parent");
  const childThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("rowan");
  const replaced: WorkbenchSubagentRelationship[] = [];
  const removed: string[] = [];
  const installed: WorkbenchSubagentRelationship[] = [];
  const rosters: string[] = [];
  const familyCalls: RemoteCall["kind"][] = [];
  const messages: Array<{ threadId: string; senderThreadId: string; senderHost?: string }> = [];
  const entries: Record<string, object> = {
    parent: { entryKind: "thread", title: "Coordinator", lifecycle: { settled: false }, metadata: { archived: false } },
    rowan: { entryKind: "thread", title: "Build derived state runtime", lifecycle: { settled: false }, metadata: { archived: false },
      profile: { kind: "profile", profileId: "builder" } },
  };
  const located = (threadId: string) => threadId === "parent" ? { projectId, harness: "codex" as const }
    : threadId === "rowan" && options.childProjectId ? { projectId: identitySchemas.ProjectIdSchema.parse(options.childProjectId), harness: "claude" as const }
      : null;
  const store = {
    getOwnedMany: async () => [],
    list: async () => ({ nextCursor: null, subagents: [] }),
    remove: async (_parent: string, identifier: string) => { removed.push(identifier); },
    replace: async (_parent: string, _reservation: string, record: WorkbenchSubagentRelationship) => { replaced.push(record); },
    reserve: async (record: object) => ({ ...record, directSubagentIndex: 3 }),
    setRemoteSettled: async () => true,
    writeRoster: async (threadId: string) => { rosters.push(threadId); },
    parentsOfRemoteChild: async () => [],
  };
  const provider = () => { throw new Error("Take back reaches its parent through the inbox."); };
  const inbox: WorkbenchSubagentControllerOptions["inbox"] = { agentTurn: async (threadId, { message }) => {
    messages.push({ threadId, senderThreadId: message.senderThreadId, ...(message.senderHost ? { senderHost: message.senderHost } : {}) });
    return { kind: "started", turnId: "turn" };
  } };
  const threadState = {
    getEntry: async (_project: string, threadId: string) => entries[threadId] ?? null,
    mutate: async () => ({ accepted: true }),
    subscribe: () => () => {},
  } as never;
  const remote = new WorkbenchRemoteSubagents({
    network: {
      self: () => ({ daemonId: self, hostname: "tower" }),
      reachable: () => new Set([self, far]),
      subscribeReachable: () => () => {},
      resolveFolder: async () => { throw new Error("Take back never resolves folders."); },
      resolveThread: async () => ({ daemonId: far, hostname: "far" }),
      call: async () => { throw new Error("Take back never prompts."); },
      family: async (_caller, _daemonId, call) => {
        familyCalls.push(call.kind);
        return { text: null, data: await options.family?.(call) ?? null };
      },
    },
    store: store as never,
    provider,
    inbox,
    profiles: async () => ({ profiles: [{ id: "builder", name: "Builder" }] as never }),
    resolveProject: async id => ({ id, rootPath: `C:/${id}`, daemonProject: false }),
    publicThreadId: async threadId => identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    resolveThread: async threadId => located(threadId),
    installChild: async record => { installed.push(record); },
    takeShellPolicyNote: () => null,
    auditCommands: async () => ({ rows: [], buckets: [], expiredTurns: 0 }),
    readChildActivity: async () => ({ lastEditAt: null, runningCalls: [] }),
    threadState,
    networkHistory: { read: async () => [] },
    stopThread: async () => {},
    pendingInputs: async () => [],
    decisions: { pendingFor: async () => [], decide: async () => {} },
    workbenchOrigin: null,
    notice: () => {},
    descendantsAsking: async () => false,
    log: () => {},
  });
  const controller = new WorkbenchSubagentController({
    provider,
    inbox,
    stopThread: async () => { throw new Error("No thread stop is needed."); },
    onRelationshipCommitted: async () => { throw new Error("Cross-folder children install on their own side."); },
    identities: {
      knownThread: (threadId: string) => ({ threadId }) as never,
      provider: (threadId: string) => located(threadId)?.harness ?? null,
      resolve: async ({ threadId }: { threadId: string }) => {
        const found = located(threadId);
        return found ? { threadId, projectId: found.projectId, bindings: [{ harness: found.harness }] } as never : null;
      },
    },
    publicThreadId: async threadId => identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => { throw new Error("Unexpected profile mutation."); } },
    resolveProjectFromCwd: async () => { throw new Error("Take back is not an agent call."); },
    subagentStore: store as never,
    threadState,
    remote,
    network: { self: () => ({ daemonId: self, hostname: "tower" }) },
  });
  return {
    controller, remote, far, self, replaced, removed, installed, rosters, familyCalls, messages,
    takeBack: () => controller.takeBack({ cwd: "C:/repo", name: "Rowan", parentThreadId, childThreadId, projectId }),
  };
}

test("taking back a child promoted from another folder of this daemon rebuilds the cross-folder record pair", async () => {
  const f = crossTakeBackFixture({ childProjectId: "kitsui" });
  try {
    await f.takeBack();
    assert.deepEqual(f.installed.map(({ threadId, parentThreadId, projectId: project, cwd, directSubagentIndex, parent, profileName }) =>
      ({ threadId, parentThreadId, project, cwd, directSubagentIndex, parent, profileName })), [{
      threadId: "rowan", parentThreadId: "parent", project: "kitsui", cwd: "C:/kitsui", directSubagentIndex: 3,
      parent: { daemonId: f.self, hostname: "tower" }, profileName: "Builder",
    }]);
    assert.deepEqual(f.replaced.map(({ threadId, cwd, title, location }) => ({ threadId, cwd, title, location })), [{
      threadId: "rowan", cwd: "C:/kitsui", title: "Build derived state runtime",
      location: { daemonId: f.self, hostname: "tower", projectId: "kitsui", settledAt: null },
    }]);
    assert.deepEqual(f.rosters, ["rowan"]);
    assert.equal(f.familyCalls.includes("childTakeBack"), false);
    assert.deepEqual(f.messages, [{ threadId: "parent", senderThreadId: "rowan" }]);
  } finally { await f.controller.dispose(); f.remote.dispose(); }
});

test("taking back a child on another daemon asks that daemon, and a refusal releases the parent's reservation", async () => {
  const taken = crossTakeBackFixture({
    childProjectId: null,
    family: async call => call.kind === "childTakeBack" ? {
      projectId: "far-folder", cwd: "/far", harness: "codex", title: "Build derived state runtime", profileId: "builder", profileName: "Builder",
    } : null,
  });
  try {
    await taken.takeBack();
    assert.deepEqual(taken.familyCalls.slice(0, 1), ["childTakeBack"]);
    assert.deepEqual(taken.replaced.map(({ cwd, location }) => ({ cwd, location })), [{
      cwd: "/far", location: { daemonId: taken.far, hostname: "far", projectId: "far-folder", settledAt: null },
    }]);
    assert.deepEqual(taken.messages, [{ threadId: "parent", senderThreadId: "rowan", senderHost: "far" }]);
  } finally { await taken.controller.dispose(); taken.remote.dispose(); }

  const refused = crossTakeBackFixture({
    childProjectId: null,
    family: async () => { throw new Error("Thread rowan does not list you as its former parent."); },
  });
  try {
    await assert.rejects(refused.takeBack(), /former parent/u);
    assert.equal(refused.replaced.length, 0);
    assert.equal(refused.removed.length, 1);
    assert.deepEqual(refused.messages, []);
  } finally { await refused.controller.dispose(); refused.remote.dispose(); }
});

test("Git adoption names resolve only an unsettled, unforwarded direct child", async () => {
  const parentThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("parent");
  const childThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("child");
  const relationship: WorkbenchSubagentRelationship = {
    createdAt: 1, updatedAt: 1, cwd: "C:/repo", directSubagentIndex: 0,
    name: "mira", parentThreadId, projectId, threadId: childThreadId,
    profileId: "profile", profileName: "profile", title: "Child",
  };
  const settledRemoteTwin: WorkbenchSubagentRelationship = {
    ...relationship, threadId: identitySchemas.WorkbenchThreadIdSchema.parse("remote-mira"),
    location: { daemonId: identitySchemas.DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222"), hostname: "far", projectId, settledAt: 5 },
  };
  let settled = false;
  let forwarded = false;
  const controller = new WorkbenchSubagentController({
    provider: () => { throw new Error("No provider turn is needed."); },
    inbox: noInbox,
    stopThread: async () => { throw new Error("No thread stop is needed."); },
    onRelationshipCommitted: async () => {},
    identities: {
      knownThread: (threadId: string) => ({ threadId }) as never,
      provider: () => "codex" as const,
      resolve: async () => null,
    },
    publicThreadId: async threadId => identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    profileStore: {
      read: async () => ({ profiles: [] }),
      mutate: async () => { throw new Error("Unexpected profile mutation."); },
    },
    resolveProjectFromCwd: async () => ({
      cwd: "C:/repo",
      project: { id: projectId, kind: "git", root: "C:/repo", rootPath: "C:/repo", roots: [] },
      root: { id: "root", name: "repo", root: "C:/repo", rootPath: "C:/repo" },
    }),
    subagentStore: {
      getOwnedMany: async (parent, _project, ids) =>
        parent === parentThreadId && ids[0] === childThreadId ? [relationship] : null,
      list: async ({ parentThreadId: parent }: { parentThreadId?: string | null }) => ({
        nextCursor: null, subagents: parent === parentThreadId ? [relationship, settledRemoteTwin] : [],
      }),
      remove: async () => {}, replace: async () => {},
      reserve: async record => ({ ...record, directSubagentIndex: 0 }),
      ...noShellPolicy,
    },
    threadState: {
      getEntry: async (_project: string, threadId: string) =>
        threadId === childThreadId ? ({ entryKind: "subagent", name: "mira", forwarded, lifecycle: { settled } }) as never : null,
    } as never,
  });
  try {
    const select = (parent = parentThreadId) => controller.resolveGitArcPeer({
      cwd: "C:/repo", parentThreadId: parent, name: "mira",
    });
    assert.deepEqual(await select(), { identity: subagentIdentity(relationship), threadId: childThreadId });
    const identityOf = (threadId: string) => controller.findOwnedSubagentIdentity({
      cwd: "C:/repo", parentThreadId, threadId: identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    });
    assert.deepEqual(await identityOf(childThreadId), subagentIdentity(relationship));
    assert.equal(await identityOf("stranger"), null);
    await assert.rejects(select(identitySchemas.WorkbenchThreadIdSchema.parse("other")), /not found|owned/i);
    settled = true;
    await assert.rejects(select(), /not found/i);
    settled = false;
    forwarded = true;
    await assert.rejects(select(), /forwarded/i);
  } finally { await controller.dispose(); }
});

test("the list asks only for unsettled children's live facts, and settle lanes never ask", async () => {
  const parentThreadId = identitySchemas.WorkbenchThreadIdSchema.parse("parent");
  const child = (name: string): WorkbenchSubagentRelationship => ({
    createdAt: 1, updatedAt: 1, cwd: "C:/repo", directSubagentIndex: 0, name, parentThreadId,
    profileId: "profile", profileName: "profile", projectId, threadId: identitySchemas.WorkbenchThreadIdSchema.parse(name), title: "Inspect code",
  });
  const activityReads: string[] = [];
  const controller = new WorkbenchSubagentController({
    provider: () => { throw new Error("No provider turn is needed."); },
    inbox: noInbox,
    stopThread: async () => { throw new Error("No thread stop is needed."); },
    onRelationshipCommitted: async () => {},
    identities: {
      knownThread: (threadId: string) => ({ threadId }) as never,
      provider: () => "codex" as const,
      resolve: async ({ threadId }: { threadId: string }) => ({
        threadId, projectId, projectRoot: "C:/repo",
        bindings: [{ harness: "codex" }],
      }) as never,
    },
    publicThreadId: async threadId => identitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => { throw new Error("Unexpected profile mutation."); } },
    resolveProjectFromCwd: async () => ({ cwd: "C:/repo", project: { id: projectId }, root: {} }) as never,
    subagentStore: {
      getOwnedMany: async () => [child("mira")],
      list: async () => ({ nextCursor: null, subagents: [child("mira"), child("done")] }),
      remove: async () => {}, replace: async () => {},
      reserve: async (record: WorkbenchSubagentRelationship) => ({ ...record, directSubagentIndex: 0 }),
      ...noShellPolicy,
    } as never,
    threadState: {
      getEntry: async (_projectId: string, threadId: string) => ({
        entryKind: "subagent", forwarded: false, activityAt: 5,
        lifecycle: { kind: "completed", reason: "agentCompleted", settled: threadId === "done" },
      }) as never,
      mutate: async () => ({ accepted: true }),
      subscribe: () => () => {},
    } as never,
    readChildActivity: async threadId => {
      activityReads.push(threadId);
      return { lastEditAt: 4, runningCalls: [] };
    },
  });
  const ask = (id: number, params: Record<string, unknown>) => controller.handleRequest({
    id, method: "workbench/subagent/list", params: { callerThreadId: "parent", cwd: "C:/repo", ...params },
  });
  try {
    const listed = await ask(1, {});
    assert.equal(listed.error, undefined, listed.error?.message);
    const rows = (listed.result as { subagents: Array<{ activity?: unknown }> }).subagents;
    assert.deepEqual(rows.map(row => row.activity), [{ kind: "reported", lastEditAt: 4, runningCalls: [] }]);
    assert.deepEqual(activityReads, ["mira"]);

    const settled = await ask(2, { settled: true });
    assert.equal(settled.error, undefined);
    assert.deepEqual(activityReads, ["mira"]);

    const settledNow = await controller.handleRequest({
      id: 3, method: "workbench/subagent/settle", params: { callerThreadId: "parent", cwd: "C:/repo", threadIds: ["mira"] },
    });
    assert.equal(settledNow.error, undefined);
    assert.deepEqual(activityReads, ["mira"]);
  } finally { await controller.dispose(); }
});
