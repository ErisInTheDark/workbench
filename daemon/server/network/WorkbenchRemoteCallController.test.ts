/*
 * No production exports. Tests protect target-side authorization: relayed calls run only with this daemon's own grant, a
 * family tie or nested-folder containment it can verify, and refusals name the grant a prompt could ask for.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { NetworkGrant } from "workbench-shared/workbench/network/network-grants";
import type { RemoteCall, RemoteCaller, SiblingRosterEntry } from "workbench-shared/workbench/network/network-remote-calls";
import type { RemoteCallPorts, RemoteCallThread } from "./remote-call-registry";
import WorkbenchRemoteCallController from "./WorkbenchRemoteCallController";

const self = DaemonIdSchema.parse("11111111-1111-4111-8111-111111111111");
const remote = DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
const id = (value: string) => WorkbenchThreadIdSchema.parse(value);
const caller: RemoteCaller = { daemonId: remote, hostname: "tower", threadId: id("caller"), title: "caller" };

function harness(options: {
  grants?: NetworkGrant[];
  threads?: Record<string, RemoteCallThread["parent"]>;
  roster?: SiblingRosterEntry[];
  remoteChildOf?: WorkbenchThreadId[];
  promotedFrom?: RemoteCaller[];
  nestedFolders?: Record<string, string>;
  threadRoots?: Record<string, string[]>;
}) {
  const executed: string[] = [];
  const ports = {
    selfDaemonId: () => self,
    grants: async () => options.grants ?? [],
    nestedFolderRoot: async (projectId: string) => options.nestedFolders?.[projectId] ?? null,
    threadRoots: async (threadId: WorkbenchThreadId) => options.threadRoots?.[threadId] ?? [],
    subagentProfiles: async () => { executed.push("profiles"); return []; },
    thread: async (threadId: WorkbenchThreadId) => threadId in (options.threads ?? {})
      ? { threadId, parent: options.threads![threadId] ?? null } : null,
    roster: async () => options.roster ?? [],
    isRemoteChild: async (parentThreadId: WorkbenchThreadId) => (options.remoteChildOf ?? []).includes(parentThreadId),
    remoteParentsOf: async () => options.remoteChildOf ?? [],
    recall: async () => { executed.push("recall"); return "history"; },
    message: async () => { executed.push("message"); },
    childStop: async () => { executed.push("stop"); },
    childForward: async () => { executed.push("forward"); },
    promotedFrom: async (_threadId: WorkbenchThreadId, who: RemoteCaller) => (options.promotedFrom ?? [])
      .some(former => former.daemonId === who.daemonId && former.threadId === who.threadId),
    childTakeBack: async () => { executed.push("take back"); return { projectId: "folder", cwd: "/p", harness: "codex" }; },
    childApprovals: async () => { executed.push("approvals"); return []; },
    childActivity: async () => { executed.push("activity"); return []; },
    childApprovalDecide: async () => { executed.push("decide"); },
    childPermissionAnswer: async () => { executed.push("answer"); },
    subagentCreate: async () => { executed.push("create"); return { threadId: id("child"), cwd: "/p", harness: "codex" }; },
    release: async () => { executed.push("release"); return 0; },
    childBlocked: async () => { executed.push("blocked"); },
    childPromoted: async () => { executed.push("promoted"); },
  } as unknown as RemoteCallPorts;
  return { controller: new WorkbenchRemoteCallController(ports), executed };
}

const grant = (overrides: Partial<NetworkGrant>): NetworkGrant => ({
  id: "33333333-3333-4333-8333-333333333333", kind: "thread", callerDaemonId: remote, callerThreadId: caller.threadId,
  callerHostname: "tower", callerTitle: "caller", targetThreadId: id("target"), targetProjectId: null, targetLabel: "target", createdAt: 1,
  ...overrides,
});
const run = (controller: WorkbenchRemoteCallController, call: RemoteCall, who = caller) =>
  controller.execute({ caller: who, call }, new AbortController().signal);
const message = (threadId: string): RemoteCall => ({ kind: "message", threadId: id(threadId), senderName: "x", message: "hi", userVisibleSimpleVersion: "hi" });

test("reading a thread needs this daemon's own grant, and a refusal names it", async () => {
  const denied = harness({ threads: { target: null } });
  const refused = await run(denied.controller, { kind: "recall", threadId: id("target"), search: false, query: "", body: null });
  assert.deepEqual(refused.kind === "denied" ? refused.need : null, { kind: "thread", threadId: "target" });
  assert.deepEqual(denied.executed, []);

  const granted = harness({ threads: { target: null }, grants: [grant({})] });
  assert.equal((await run(granted.controller, { kind: "recall", threadId: id("target"), search: false, query: "", body: null })).kind, "ok");
  assert.deepEqual(granted.executed, ["recall"]);
});

test("a grant held by another thread of the same daemon does not transfer", async () => {
  const { controller, executed } = harness({ threads: { target: null }, grants: [grant({})] });
  assert.equal((await run(controller, message("target"), { ...caller, threadId: id("other") })).kind, "denied");
  assert.deepEqual(executed, []);
});

test("a call kind this daemon does not know fails by name, and a known call's extra fields from a newer caller are ignored", async () => {
  const { controller, executed } = harness({ threads: { child: { threadId: id("caller"), daemonId: remote } } });
  const future = await controller.execute({ caller, call: { kind: "callFromTheFuture", threadIds: ["child"] } }, new AbortController().signal);
  assert.equal(future.kind, "failed");
  assert.match(future.kind === "failed" ? future.failure : "", /callFromTheFuture/);
  const stop = await controller.execute({ caller, call: { kind: "childStop", threadIds: [id("child")], gentle: true } }, new AbortController().signal);
  assert.equal(stop.kind, "ok");
  assert.deepEqual(executed, ["stop"]);
});

test("only a child's recorded parent may stop it", async () => {
  const { controller, executed } = harness({ threads: { child: { threadId: id("caller"), daemonId: remote } } });
  assert.equal((await run(controller, { kind: "childStop", threadIds: [id("child")] }, { ...caller, threadId: id("stranger") })).kind, "denied");
  assert.equal((await run(controller, { kind: "childStop", threadIds: [id("child")] }, { ...caller, daemonId: self })).kind, "denied");
  assert.equal((await run(controller, { kind: "childStop", threadIds: [id("child")] })).kind, "ok");
  assert.deepEqual(executed, ["stop"]);
});

test("only a child's recorded parent may forward it or read and decide its approvals and permission requests; a thread grant is not enough", async () => {
  const calls: RemoteCall[] = [
    { kind: "childForward", threadId: id("child"), forwarded: true },
    { kind: "childApprovals", threadId: id("child") },
    { kind: "childApprovalDecide", threadId: id("child"), requestKey: "key", decision: { kind: "allowOnce" } },
    { kind: "childPermissionAnswer", threadId: id("child"), requestKey: "key", response: { answers: { decision: { answers: ["Approve"] } } } },
  ];
  const stranger = harness({
    threads: { child: { threadId: id("caller"), daemonId: remote } }, grants: [grant({ targetThreadId: id("child") })],
  });
  for (const call of calls) assert.equal((await run(stranger.controller, call, { ...caller, threadId: id("stranger") })).kind, "denied");
  assert.deepEqual(stranger.executed, []);
  const parent = harness({ threads: { child: { threadId: id("caller"), daemonId: remote } } });
  for (const call of calls) assert.equal((await run(parent.controller, call)).kind, "ok");
  assert.deepEqual(parent.executed, ["forward", "approvals", "decide", "answer"]);
});

test("a sibling on the child's parent-pushed roster may message it; anyone else needs a grant and gets no prompt-free path", async () => {
  const parent = { threadId: id("parent"), daemonId: DaemonIdSchema.parse("44444444-4444-4444-8444-444444444444") };
  const roster = [{ daemonId: remote, threadId: caller.threadId, name: "luna" }];
  const listed = harness({ threads: { child: parent }, roster });
  assert.equal((await run(listed.controller, message("child"))).kind, "ok");

  const stale = harness({ threads: { child: parent }, roster: [] });
  const refused = await run(stale.controller, message("child"));
  assert.equal(refused.kind, "denied");
  assert.deepEqual(stale.executed, []);
});

test("a remote child may message its local parent, and a local child's remote sibling may message it", async () => {
  const toParent = harness({ threads: { parent: null }, remoteChildOf: [id("parent")] });
  assert.equal((await run(toParent.controller, message("parent"))).kind, "ok");
  const toSibling = harness({ threads: { sibling: { threadId: id("parent"), daemonId: null } }, remoteChildOf: [id("parent")] });
  assert.equal((await run(toSibling.controller, message("sibling"))).kind, "ok");
});

test("only a remote child some local thread records may report its block or end its relationship for promotion", async () => {
  const calls: RemoteCall[] = [{ kind: "childBlocked", asks: "Which arrow?" }, { kind: "childPromoted" }];
  const stranger = harness({ grants: [grant({})] });
  for (const call of calls) assert.equal((await run(stranger.controller, call)).kind, "denied");
  assert.deepEqual(stranger.executed, []);
  const child = harness({ remoteChildOf: [id("parent")] });
  for (const call of calls) assert.equal((await run(child.controller, call)).kind, "ok");
  assert.deepEqual(child.executed, ["blocked", "promoted"]);
});

test("only a child's recorded parent may read its live activity", async () => {
  const childRead: RemoteCall = { kind: "childActivity", threadIds: [id("child")] };
  const strangers = harness({ threads: { child: { threadId: id("caller"), daemonId: remote } }, grants: [grant({ targetThreadId: id("child") })] });
  assert.equal((await run(strangers.controller, childRead, { ...caller, threadId: id("stranger") })).kind, "denied");
  assert.deepEqual(strangers.executed, []);
  const parent = harness({ threads: { child: { threadId: id("caller"), daemonId: remote } } });
  assert.equal((await run(parent.controller, childRead)).kind, "ok");
  assert.deepEqual(parent.executed, ["activity"]);
});

test("creating subagents needs a folder grant for that exact folder", async () => {
  const create: RemoteCall = {
    kind: "subagentCreate", projectId: ProjectIdSchema.parse("folder"), profileId: "p", name: "n", title: "t", message: "m",
    userVisibleSimpleVersion: "m", directSubagentIndex: 0, siblings: [],
  };
  const other = harness({ grants: [grant({ kind: "folder", targetThreadId: null, targetProjectId: ProjectIdSchema.parse("other") })] });
  assert.equal((await run(other.controller, create)).kind, "denied");
  const granted = harness({ grants: [grant({ kind: "folder", targetThreadId: null, targetProjectId: ProjectIdSchema.parse("folder") })] });
  assert.equal((await run(granted.controller, create)).kind, "ok");
  assert.deepEqual(granted.executed, ["create"]);
});

test("a local thread reaches nested folders inside its own project roots without a grant; any other folder still needs one", async () => {
  const folder = ProjectIdSchema.parse("public");
  const calls: RemoteCall[] = [
    { kind: "subagentProfiles", projectId: folder },
    { kind: "subagentCreate", projectId: folder, profileId: "p", name: "n", title: "t", message: "m", userVisibleSimpleVersion: "m",
      directSubagentIndex: 0, siblings: [] },
  ];
  const local = { ...caller, daemonId: self };
  const nested = harness({ nestedFolders: { public: "/wrapper/vendor/public" }, threadRoots: { caller: ["/wrapper"] } });
  for (const call of calls) assert.equal((await run(nested.controller, call, local)).kind, "ok");
  assert.deepEqual(nested.executed, ["profiles", "create"]);

  const refusals = [
    { who: caller, setup: harness({ nestedFolders: { public: "/wrapper/vendor/public" }, threadRoots: { caller: ["/wrapper"] } }) },
    { who: local, setup: harness({ nestedFolders: { public: "/elsewhere/public" }, threadRoots: { caller: ["/wrapper"] } }) },
    { who: local, setup: harness({ threadRoots: { caller: ["/wrapper"] } }) },
    { who: { ...local, threadId: id("stranger") }, setup: harness({ nestedFolders: { public: "/wrapper/vendor/public" }, threadRoots: { caller: ["/wrapper"] } }) },
  ];
  for (const { who, setup } of refusals) {
    for (const call of calls) assert.equal((await run(setup.controller, call, who)).kind, "denied");
    assert.deepEqual(setup.executed, []);
  }
});

test("only a top-level thread's former parent may take it back; a grant or another thread of that daemon is not enough", async () => {
  const takeBack: RemoteCall = { kind: "childTakeBack", threadId: id("child"), name: "Rowan", directSubagentIndex: 2, siblings: [] };
  const former = harness({ threads: { child: null }, promotedFrom: [caller] });
  assert.equal((await run(former.controller, takeBack, { ...caller, threadId: id("stranger") })).kind, "denied");
  assert.equal((await run(former.controller, takeBack, { ...caller, daemonId: self })).kind, "denied");
  assert.equal((await run(former.controller, takeBack)).kind, "ok");
  assert.deepEqual(former.executed, ["take back"]);

  const granted = harness({ threads: { child: null }, grants: [grant({ targetThreadId: id("child") })] });
  assert.equal((await run(granted.controller, takeBack)).kind, "denied");
  const alreadyChild = harness({ threads: { child: { threadId: id("caller"), daemonId: remote } }, promotedFrom: [caller] });
  assert.equal((await run(alreadyChild.controller, takeBack)).kind, "denied");
  assert.deepEqual([...granted.executed, ...alreadyChild.executed], []);
});

test("a caller may always release its own grants", async () => {
  const { controller, executed } = harness({});
  assert.equal((await run(controller, { kind: "release" })).kind, "ok");
  assert.deepEqual(executed, ["release"]);
});
