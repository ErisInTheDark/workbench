/*
 * Exports: none; tests protect peer discovery and real cross-device integration, including partial completion, clones,
 * grant-checked arc transfers and thread mirrors with their submodule members.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema, type DaemonId,
} from "workbench-shared/workbench/identity";
import { GitPeerTransferSchema, type GitBranchPosition } from "workbench-shared/workbench/git/git-peer-contracts";
import { GitMirrorRelayRequestSchema } from "workbench-shared/workbench/git/git-mirror-contracts";
import { checkpointNamespace } from "workbench-shared/workbench/git/git-arc-storage";
import type { DaemonWorkspaceQuery, WorkspaceProjects } from "workbench-shared/workbench/workspace/workspace-observation";
import WorkbenchGitPeerRelay, { GitPeerUnsupportedError, type GitPeerLocation } from "./WorkbenchGitPeerRelay";
import WorkbenchGitPeerSync from "./WorkbenchGitPeerSync";
import { PEER_SYNC_DIVERGED_FIXTURE } from "./WorkbenchGitPeerSync.test.fixtures";

const daemonRequire = createRequire(import.meta.url);
const { default: WorkbenchGitPeerController } = daemonRequire(
  "../../../daemon/server/git/WorkbenchGitPeerController",
) as typeof import("../../../daemon/server/git/WorkbenchGitPeerController");
const { default: WorkbenchProjectCreationController } = daemonRequire(
  "../../../daemon/server/project/WorkbenchProjectCreationController",
) as typeof import("../../../daemon/server/project/WorkbenchProjectCreationController");
const { default: GitTestFixtureCache } = daemonRequire(
  "../../../daemon/server/lib/workbench/git/GitTestFixtureCache.ts",
) as typeof import("../../../daemon/server/lib/workbench/git/GitTestFixtureCache");
const { default: GitArcTransfer } = daemonRequire(
  "../../../daemon/server/lib/workbench/git/GitArcTransfer",
) as typeof import("../../../daemon/server/lib/workbench/git/GitArcTransfer");
const { default: WorkbenchGitCheckpointController } = daemonRequire(
  "../../../daemon/server/lib/workbench/git/WorkbenchGitCheckpointController",
) as typeof import("../../../daemon/server/lib/workbench/git/WorkbenchGitCheckpointController");
const { default: WorkbenchGitRepository } = daemonRequire(
  "../../../daemon/server/lib/workbench/git/WorkbenchGitRepository",
) as typeof import("../../../daemon/server/lib/workbench/git/WorkbenchGitRepository");
const { default: WorkbenchGitMirrorController } = daemonRequire(
  "../../../daemon/server/git/WorkbenchGitMirrorController",
) as typeof import("../../../daemon/server/git/WorkbenchGitMirrorController");
const { default: GitArcRegistry } = daemonRequire(
  "../../../daemon/server/lib/workbench/git/GitArcRegistry",
) as typeof import("../../../daemon/server/lib/workbench/git/GitArcRegistry");

const desktop = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
const server = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002");
const own = { daemonId: desktop, projectId: ProjectIdSchema.parse("desktop-checkout") };
const peer = { daemonId: server, projectId: ProjectIdSchema.parse("server-checkout") };

function location(target: GitPeerLocation, hostname: string, rootPath = `/${hostname}/workbench`) {
  return { target, daemonId: target.daemonId, hostname, name: "workbench", rootPath,
    project: { id: target.projectId, kind: "git" as const, lastCommitTimeMs: null, name: "workbench", relativePath: "",
      rootPath, roots: [] } };
}

/** A submodule's catalogued folder inside `nestedIn`, as daemons list commits-mode submodules. */
function nestedLocation(target: GitPeerLocation, hostname: string, rootPath: string, nestedIn: string) {
  const listed = location(target, hostname, rootPath);
  return { ...listed, project: { ...listed.project, nestedIn } };
}

const desktopCopy = { daemonId: desktop, projectId: ProjectIdSchema.parse("desktop-copy") };
type TransferPort = Omit<ConstructorParameters<typeof WorkbenchGitPeerSync>[0]["relay"], "clone" | "cloneInto" | "sendArc" | "sendMirror">;

/** `nested` folders form their own logical project, as a submodule's folders do. */
function harness(transferRelay?: ConstructorParameters<typeof WorkbenchGitPeerSync>[0]["relay"], sameDevice = false,
  nested: ReadonlyArray<ReturnType<typeof nestedLocation>> = []) {
  const positions = new Map<string, GitBranchPosition>();
  const listeners = new Set<() => void>();
  const fetches: Array<{ sender: GitPeerLocation; receiver: GitPeerLocation; settle(error?: Error): void }> = [];
  const projects: WorkspaceProjects = {
    projects: [{
      id: LogicalProjectIdSchema.parse("00000000-0000-4000-8000-0000000000aa"), matchKey: "remote://example.com/workbench",
      label: "workbench",
      // A worktree shares its checkout's repository, so it never counts as a peer.
      locations: [location(own, "desktop"),
        location({ daemonId: desktop, projectId: ProjectIdSchema.parse("desktop-worktree") }, "desktop", "/desktop/workbench/.workbench/worktrees/fix"),
        location(peer, "server"), ...sameDevice ? [location(desktopCopy, "desktop", "/desktop/workbench-copy")] : []],
    }, ...nested.length ? [{
      id: LogicalProjectIdSchema.parse("00000000-0000-4000-8000-0000000000ab"), matchKey: "remote://example.com/public",
      label: "public", locations: [...nested],
    }] : []],
    observedProjects: [], summaries: {}, sources: [], catalogues: [], navigation: [],
  };
  const source = (daemonId: DaemonId) => ({
    available: true,
    observe: (query: DaemonWorkspaceQuery, listener: () => void) => {
      listeners.add(listener);
      const key = query.kind === "branchPosition" ? `${daemonId}/${query.projectId}` : "";
      return {
        getSnapshot: () => {
          const position = positions.get(key) ?? null;
          return { phase: position ? "current" as const : "pending" as const, failure: null, value: position ? {
            subscriptionId: "00000000-0000-4000-8000-0000000000ff", generation: 1, revision: 1, phase: "current" as const,
            failure: null, kind: "branchPosition" as const, position,
          } : null };
        },
        retarget: () => undefined,
        release: () => { listeners.delete(listener); },
      };
    },
  });
  const sync = new WorkbenchGitPeerSync({
    sources: { get: id => source(id), subscribe: () => () => undefined },
    workspace: { getSnapshot: () => projects, subscribe: () => () => undefined },
    relay: transferRelay ?? {
      fetch: (sender, receiver) => new Promise<string>((resolve, reject) => {
        fetches.push({ sender, receiver, settle: error => error ? reject(error) : resolve("") });
      }),
      integrate: async () => ({ kind: "current" }),
      inspect: async () => ({ head: sha("a"), incoming: sha("b"), ahead: 1, behind: 1 }),
      clone: async () => ({ accepted: false, reason: "exists" }),
      cloneInto: async () => assert.fail("no folder copy here"),
      sendArc: async () => assert.fail("no arc transfer here"),
      sendMirror: async () => assert.fail("no mirror here"),
    },
    log: () => undefined,
  });
  const emit = (key: GitPeerLocation, position: GitBranchPosition) => {
    positions.set(`${key.daemonId}/${key.projectId}`, position);
    for (const listener of [...listeners]) listener();
  };
  return { sync, fetches, emit };
}

const settled = () => new Promise(resolve => setImmediate(resolve));
const sha = (digit: string) => digit.repeat(40);

async function checkouts(t: test.TestContext) {
  const fixture = await new GitTestFixtureCache().copy(PEER_SYNC_DIVERGED_FIXTURE);
  t.after(fixture.dispose);
  const roots = new Map([[desktop, fixture.root], [server, path.join(fixture.bundleRoot, "server")]]);
  const { local, incoming } = fixture.state;
  const execute = promisify(execFile);
  const git = async (id: DaemonId, ...args: string[]) => (await execute("git", args, {
    cwd: roots.get(id)!, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  })).stdout.trim();
  const write = (id: DaemonId, file: string, content: string) => fs.writeFile(path.join(roots.get(id)!, file), content);
  const commit = async (id: DaemonId, file: string, content: string) => {
    await write(id, file, content);
    await git(id, "add", file);
    await git(id, "commit", "-m", file);
    return git(id, "rev-parse", "HEAD");
  };
  const origins = new Map<DaemonId, string>();
  const projectsRoot = await fs.realpath(await fs.mkdtemp(path.join(fixture.bundleRoot, "projects-")));
  const rediscovered: string[] = [];
  const arcGrants = new Set<string>();
  // Each daemon's mirrors relay through the sync `observe` last built; the desktop's is built last, so it owns this
  // process's publication gate as the mirroring source.
  let relaying: WorkbenchGitPeerSync | null = null;
  const mirrorLogs: string[] = [];
  const mirrors = new Map<DaemonId, InstanceType<typeof WorkbenchGitMirrorController>>();
  for (const id of [server, desktop]) {
    const root = roots.get(id)!;
    const location = id === desktop ? own : peer;
    const mirror = new WorkbenchGitMirrorController({
      projects: async () => [{ projectId: location.projectId, root }],
      resolveRoot: async () => root,
      transitions: { run: async (_root, operation) => await operation() },
      resolveIdentity: async ({ threadId }) => ({ threadId }),
      selfDaemonId: () => id,
      selfHostname: () => id === desktop ? "desktop" : "server",
      relay: async request => {
        if (!relaying) throw new Error("No app relays mirrors yet.");
        return await relaying.mirrorForAgent(id, request, null);
      },
      removeAtPeer: async caller => {
        await mirrors.get(id === desktop ? server : desktop)!.removeReplica({ daemonId: id, threadId: caller.threadId }, peer.projectId);
      },
      shellKind: () => null,
      // Mirror logs come from background work, where a throw would escape every test; they are asserted empty instead.
      log: entry => mirrorLogs.push(`${entry.subject}: ${String(entry.error ?? entry.detail ?? "")}`),
      watch: () => ({ close: () => undefined }),
      // Background syncs never fire within a test; each step below pushes explicitly.
      debounceMs: 3_600_000,
    });
    t.after(() => mirror.dispose());
    mirrors.set(id, mirror);
  }
  for (const [id, root] of roots) {
    const controller = new WorkbenchGitPeerController({
      resolveRoot: async () => root,
      transitions: {
        run: async <T>(_root: string, operation: () => Promise<T>) => operation(),
        runMany: async <T>(_roots: readonly string[], operation: () => Promise<T>) => operation(),
      },
      creation: new WorkbenchProjectCreationController({ catalog: {
        readDiscoverySettings: async () => ({ paths: [projectsRoot] }), discoverCreatedProject: async () => null,
      } }),
      rediscover: async rootPath => { rediscovered.push(rootPath); },
      authorizeArcSender: async caller => arcGrants.has(`${caller.daemonId}/${caller.threadId}`),
      mirrors: mirrors.get(id)!,
      log: entry => assert.fail(`${entry.subject}: ${String(entry.error ?? entry.detail ?? "")}`),
    });
    const http = createServer((request, response) => {
      const routed = new URL(request.url!, "http://localhost");
      routed.searchParams.delete("wb-daemon");
      request.url = `${routed.pathname}${routed.search}`;
      void controller.handleHttpRequest(request, response);
    });
    t.after(() => new Promise<void>((resolve, reject) => {
      http.close(error => error ? reject(error) : resolve());
      http.closeAllConnections();
    }));
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    origins.set(id, `http://127.0.0.1:${address.port}`);
  }
  const relay = new WorkbenchGitPeerRelay({ sources: { get: id => ({
    id, available: true, httpOrigin: origins.get(id)!,
    retain: () => () => undefined, subscribe: () => () => undefined,
    getSnapshot: () => ({ daemonId: id, hostname: id === desktop ? "desktop" : "server", connection: "current" as const,
      generation: 1, failure: null }),
  }) } });
  t.after(() => relay.dispose());
  const observe = (port: TransferPort = relay) => {
    const h = harness({
      fetch: (...args) => port.fetch(...args), inspect: (...args) => port.inspect(...args),
      integrate: (...args) => port.integrate(...args), clone: (...args) => relay.clone(...args),
      cloneInto: (...args) => relay.cloneInto(...args),
      sendArc: (...args) => relay.sendArc(...args), sendMirror: (...args) => relay.sendMirror(...args),
    });
    h.sync.observe(own, () => undefined);
    h.emit(own, { branch: "main", head: local, peers: [{ ...peer, tip: incoming, ahead: 1, behind: 1 }] });
    t.after(() => h.sync.dispose());
    relaying = h.sync;
    return h.sync;
  };
  const relayThrough = (sync: WorkbenchGitPeerSync | null) => { relaying = sync; };
  return { roots, git, write, commit, local, incoming, relay, observe, projectsRoot, rediscovered, execute, arcGrants, mirrors, relayThrough, mirrorLogs };
}

test("a clone streams a folder through the app into a new project on another daemon, sharing one identity", async t => {
  const f = await checkouts(t);
  const result = await f.observe().clone({ source: own, destination: { daemonId: server, parentPath: f.projectsRoot, name: "copy" } });
  const copy = path.join(f.projectsRoot, "copy");
  assert.deepEqual(result, { accepted: true, path: copy, projectId: null });
  const git = async (cwd: string, ...args: string[]) => (await f.execute("git", args, { cwd, windowsHide: true })).stdout.trim();
  assert.equal(await git(copy, "rev-parse", "HEAD"), f.local);
  const identity = await f.git(desktop, "config", "--get", "workbench.identity");
  assert.equal(await git(copy, "config", "--get", "workbench.identity"), identity);
  assert.deepEqual(f.rediscovered, [f.roots.get(desktop)]);
  const taken = await f.observe().clone({ source: own, destination: { daemonId: server, parentPath: f.projectsRoot, name: "copy" } });
  assert.deepEqual(taken, { accepted: false, reason: "exists" });
});

test("an approved arc transfer streams through the app into the peer's staging ref; an unapproved one stages nothing", async t => {
  const f = await checkouts(t);
  const sender = f.roots.get(desktop)!;
  const repository = await WorkbenchGitRepository.open(sender);
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ cwd: sender, threadId: "sender", intentName: "moving work", paths: ["arc.txt"] });
  await fs.writeFile(path.join(sender, "arc.txt"), "pending\n");
  await controller.createProposal({ cwd: sender, threadId: "sender", paths: ["arc.txt"], title: "arc work", description: "" });
  const exported = await new GitArcTransfer(repository).export("sender");
  const request = {
    caller: { threadId: WorkbenchThreadIdSchema.parse("sender"), title: "sender" }, projectId: own.projectId, target: peer,
    branch: exported.manifest.branch, transferId: exported.transferId,
  };
  const sync = f.observe();
  await assert.rejects(sync.sendArcForAgent(desktop, request), /not approved the sending thread/u);
  const receiver = new GitArcTransfer(await WorkbenchGitRepository.open(f.roots.get(server)!));
  assert.deepEqual(await receiver.list(), []);

  f.arcGrants.add(`${desktop}/sender`);
  assert.deepEqual(await sync.sendArcForAgent(desktop, request), { kind: "sent", transferId: exported.transferId });
  const staged = await receiver.list();
  assert.deepEqual(staged.map(({ transferId, manifest }) => ({ transferId, pending: manifest.pending.length })),
    [{ transferId: exported.transferId, pending: 1 }]);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.incoming);

  const otherProject = { ...request, target: { daemonId: server, projectId: ProjectIdSchema.parse("unrelated") } };
  assert.deepEqual(await sync.sendArcForAgent(desktop, otherProject),
    { kind: "failed", failure: "Arc work can only be sent to another folder of the same project." });
});

test("a mirrored thread's claimed files land in the peer folder, deny its threads, grow before publishing and leave on stop", async t => {
  const f = await checkouts(t);
  const sender = f.roots.get(desktop)!;
  const receiver = f.roots.get(server)!;
  const arcs = new WorkbenchGitCheckpointController();
  const sync = f.observe();
  await arcs.createAndStartPlan({ cwd: sender, threadId: "sender", intentName: "mirrored work", paths: ["mirror.txt"] });
  await fs.writeFile(path.join(sender, "mirror.txt"), "mine\n");
  await arcs.createAndStartPlan({ cwd: receiver, threadId: "local", intentName: "peer work", paths: ["taken.txt"] });
  const caller = { threadId: "sender", title: "sender", projectId: own.projectId, cwd: sender };
  const peerFolder = { ...peer, hostname: "server", rootPath: receiver };
  const desktopMirrors = f.mirrors.get(desktop)!;

  await assert.rejects(desktopMirrors.start(caller, sender, peerFolder, { ignored: [], shell: "local" }), /not approved/u);
  f.arcGrants.add(`${desktop}/sender`);
  await desktopMirrors.start(caller, sender, peerFolder, { ignored: [], shell: "local" });
  assert.equal(await fs.readFile(path.join(receiver, "mirror.txt"), "utf8"), "mine\n");
  const held = async () => (await new GitArcRegistry(await WorkbenchGitRepository.open(receiver)).list())
    .find(entry => entry.threadId === "sender" && entry.phase !== "resolved")?.claimedPaths ?? null;
  assert.deepEqual(await held(), ["mirror.txt"]);
  await assert.rejects(arcs.addToArc({ cwd: receiver, threadId: "local", paths: ["mirror.txt"] }));

  // Growth installs first: a path the peer's own thread holds fails the claim here, unchanged.
  await assert.rejects(arcs.addToArc({ cwd: sender, threadId: "sender", paths: ["taken.txt"] }), /refused/u);
  assert.deepEqual((await arcs.findActiveClaim({ cwd: sender, threadId: "sender" }))?.claimedPaths, ["mirror.txt"]);
  await arcs.addToArc({ cwd: sender, threadId: "sender", paths: ["second.txt"] });
  assert.deepEqual(await held(), ["mirror.txt", "second.txt"]);

  // An unreachable peer cannot deny anything, so growth waits for it instead.
  f.relayThrough(null);
  await assert.rejects(arcs.addToArc({ cwd: sender, threadId: "sender", paths: ["third.txt"] }), /offline or unreachable.*wb git mirror stop/su);
  assert.deepEqual((await arcs.findActiveClaim({ cwd: sender, threadId: "sender" }))?.claimedPaths, ["mirror.txt", "second.txt"]);
  f.relayThrough(sync);

  assert.match(await desktopMirrors.stop(caller, sender), /went back to its HEAD/u);
  assert.equal(await held(), null);
  await assert.rejects(fs.access(path.join(receiver, "mirror.txt")));
  await arcs.addToArc({ cwd: receiver, threadId: "local", paths: ["mirror.txt"] });
  assert.deepEqual(f.mirrorLogs, []);
});

test("a mirror's submodules are members: claimed files land in the peer's submodule, deny its threads there, grow first and leave on stop", async t => {
  const f = await checkouts(t);
  const sender = f.roots.get(desktop)!;
  const receiver = f.roots.get(server)!;
  const run = async (cwd: string, ...args: string[]) => (await f.execute("git", args, { cwd, windowsHide: true })).stdout.trim();
  const upstream = path.join(path.dirname(receiver), "public-upstream");
  await run(path.dirname(receiver), "init", "--quiet", "-b", "main", upstream);
  await fs.writeFile(path.join(upstream, "readme.md"), "public\n");
  await run(upstream, "add", "readme.md");
  await run(upstream, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "public");
  // The receiver lacks the second submodule, which the sender's thread never touches.
  for (const [root, names] of [[sender, ["public", "docs"]], [receiver, ["public"]]] as const) {
    for (const name of names) {
      await run(root, "clone", "--quiet", upstream, name);
      for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) {
        await run(path.join(root, name), "config", key!, value!);
      }
    }
    await fs.writeFile(path.join(root, ".gitmodules"), names.map(name => `[submodule "${name}"]\n\tpath = ${name}\n\turl = ${upstream.replace(/\\/gu, "/")}\n`).join(""));
  }
  const [senderPublic, receiverPublic] = [path.join(sender, "public"), path.join(receiver, "public")];
  const arcs = new WorkbenchGitCheckpointController();
  f.observe();
  f.arcGrants.add(`${desktop}/sender`);
  await arcs.createAndStartPlan({ cwd: senderPublic, threadId: "sender", intentName: "public work", paths: ["api.ts"] });
  await fs.writeFile(path.join(senderPublic, "api.ts"), "mine\n");
  await arcs.createAndStartPlan({ cwd: receiverPublic, threadId: "local", intentName: "peer work", paths: ["taken.ts"] });
  const caller = { threadId: "sender", title: "sender", projectId: own.projectId, cwd: sender };
  const desktopMirrors = f.mirrors.get(desktop)!;

  const started = await desktopMirrors.start(caller, sender, { ...peer, hostname: "server", rootPath: receiver }, { ignored: [], shell: "local" });
  assert.match(started, /Submodules mirrored: docs \(problem: .*cannot take submodule docs.*\), public\./u);
  assert.equal(await fs.readFile(path.join(receiverPublic, "api.ts"), "utf8"), "mine\n");
  const held = async () => (await new GitArcRegistry(await WorkbenchGitRepository.open(receiverPublic)).list())
    .find(entry => entry.threadId === "sender" && entry.phase !== "resolved")?.claimedPaths ?? null;
  assert.deepEqual(await held(), ["api.ts"]);
  await assert.rejects(arcs.addToArc({ cwd: receiverPublic, threadId: "local", paths: ["api.ts"] }));

  // Growth in a member installs first, like a folder's.
  await assert.rejects(arcs.addToArc({ cwd: senderPublic, threadId: "sender", paths: ["taken.ts"] }), /\(public\) refused/u);
  await arcs.addToArc({ cwd: senderPublic, threadId: "sender", paths: ["second.ts"] });
  assert.deepEqual(await held(), ["api.ts", "second.ts"]);

  assert.match(await desktopMirrors.stop(caller, sender), /went back to its HEAD/u);
  assert.equal(await held(), null);
  await assert.rejects(fs.access(path.join(receiverPublic, "api.ts")));
  // Stopped members no longer gate the submodule's claims.
  await arcs.addToArc({ cwd: senderPublic, threadId: "sender", paths: ["taken.ts"] });
  assert.deepEqual(f.mirrorLogs, []);
});

test("a mirror member's branch follows between both folders' catalogued copies of its submodule", async () => {
  const fetched: Array<[GitPeerLocation, GitPeerLocation]> = [];
  const ownPublic = { daemonId: desktop, projectId: ProjectIdSchema.parse("desktop-public") };
  const peerPublic = { daemonId: server, projectId: ProjectIdSchema.parse("server-public") };
  const relay: ConstructorParameters<typeof WorkbenchGitPeerSync>[0]["relay"] = {
    fetch: async (sender, receiver) => { fetched.push([sender, receiver]); return sha("b"); },
    inspect: async () => ({ head: sha("a"), incoming: sha("b"), ahead: 0, behind: 1 }),
    integrate: async () => ({ kind: "current" }),
    clone: async () => assert.fail("no clone here"), cloneInto: async () => assert.fail("no folder copy here"),
    sendArc: async () => assert.fail("no arc transfer here"), sendMirror: async () => assert.fail("no mirror send here"),
  };
  const nested = [
    nestedLocation(ownPublic, "desktop", "/desktop/workbench/public", "/desktop/workbench"),
    nestedLocation(peerPublic, "server", "/server/workbench/public", "/server/workbench"),
  ];
  const request = GitMirrorRelayRequestSchema.parse({
    caller: { threadId: WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-0000000000aa"), title: "sender" },
    projectId: own.projectId, peer, direction: "follow", branch: "main", submodule: "public",
  });
  assert.deepEqual(await harness(relay, false, nested).sync.mirrorForAgent(desktop, request, null), { kind: "followed", state: "current", reason: null });
  assert.deepEqual(fetched, [[ownPublic, peerPublic]]);
  assert.deepEqual(await harness(relay, false, nested.slice(0, 1)).sync.mirrorForAgent(desktop, request, null), {
    kind: "failed", failure: "public is not a catalogued folder on both devices.",
  });
  assert.equal(fetched.length, 1);
});

test("fast-forward pulls refuse divergence without changing either checkout", async t => {
  const f = await checkouts(t);
  let integrations = 0;
  const result = await f.observe({
    fetch: (...args) => f.relay.fetch(...args),
    inspect: (...args) => f.relay.inspect(...args),
    integrate: (...args) => {
      integrations++;
      return f.relay.integrate(...args);
    },
  }).transfer(GitPeerTransferSchema.parse({
    action: "pull", location: own, peer, mode: "fastForward",
  }));
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.equal(result.progress, "none");
  assert.equal(integrations, 0);
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), f.local);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.incoming);
});

test("fast-forward pulls advance only the receiver to the existing sender commit", async t => {
  const f = await checkouts(t);
  await f.git(server, "fetch", f.roots.get(desktop)!, "main");
  await f.git(server, "merge", "--no-edit", "FETCH_HEAD");
  const incoming = await f.git(server, "rev-parse", "HEAD");
  const result = await f.observe().transfer(GitPeerTransferSchema.parse({
    action: "pull", location: own, peer, mode: "fastForward",
  }));
  assert.equal(result.kind, "applied", result.kind === "blocked" ? result.reason : undefined);
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), incoming);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), incoming);
});

/** Relays every call while recording which daemon each integration mutated. */
function recording(f: Awaited<ReturnType<typeof checkouts>>, after?: (receiver: GitPeerLocation) => Promise<void>) {
  const integrated: DaemonId[] = [];
  const port: TransferPort = {
    fetch: f.relay.fetch.bind(f.relay),
    inspect: f.relay.inspect.bind(f.relay),
    integrate: async (...args) => {
      integrated.push(args[0].daemonId);
      const result = await f.relay.integrate(...args);
      await after?.(args[0]);
      return result;
    },
  };
  return { integrated, port };
}

test("rebase pulls replay only this folder's unpublished commits and never move the peer", async t => {
  const f = await checkouts(t);
  await f.git(desktop, "update-ref", "-d", "refs/remotes/published/main");
  const checkpoints = checkpointNamespace("source");
  const checkpoint = await f.git(desktop, "commit-tree", await f.git(desktop, "rev-parse", "HEAD^{tree}"),
    "-p", f.local, "-m", "source checkpoint");
  // Writing through the repository lands the checkpoint wherever arc storage keeps it, real ref or state tree.
  await new WorkbenchGitRepository(f.roots.get(desktop)!).updateRef(`${checkpoints}/${checkpoint}`, checkpoint);
  const { integrated, port } = recording(f);
  const result = await f.observe(port).transfer({ action: "pull", location: own, peer, mode: "rebase" });
  assert.equal(result.kind, "applied");
  assert.deepEqual(integrated, [desktop]);
  const head = await f.git(desktop, "rev-parse", "HEAD");
  assert.equal(await f.git(desktop, "rev-parse", "HEAD^"), f.incoming);
  assert.equal(await f.git(desktop, "show", "HEAD:local.txt"), "local");
  const remapped = await new WorkbenchGitRepository(f.roots.get(desktop)!).listRefsWithValues(checkpoints);
  assert.equal(remapped.length, 1);
  assert.equal(await f.git(desktop, "rev-parse", `${remapped[0]!.value}^`), head);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.incoming);
});

test("rebase pulls refuse to rewrite published local commits without moving either checkout", async t => {
  const f = await checkouts(t);
  const result = await f.observe().transfer({ action: "pull", location: own, peer, mode: "rebase" });
  assert.equal(result.kind, "blocked");
  assert.deepEqual(result.kind === "blocked" && result.location, own);
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), f.local);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.incoming);
});

test("merge pulls join both histories here without moving the peer", async t => {
  const f = await checkouts(t);
  const { integrated, port } = recording(f);
  const result = await f.observe(port).transfer({ action: "pull", location: own, peer, mode: "merge" });
  assert.equal(result.kind, "applied");
  assert.deepEqual(integrated, [desktop]);
  assert.deepEqual((await f.git(desktop, "rev-parse", "HEAD^1", "HEAD^2")).split(/\r?\n/u), [f.local, f.incoming]);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.incoming);
});

test("pushes fast-forward a peer holding nothing new", async t => {
  const f = await checkouts(t);
  await f.git(server, "fetch", f.roots.get(desktop)!, "main");
  await f.git(server, "reset", "--hard", `${f.local}^`);
  const { integrated, port } = recording(f);
  const result = await f.observe(port).transfer({ action: "push", location: own, peer });
  assert.equal(result.kind, "applied");
  assert.deepEqual(integrated, [server]);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.local);
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), f.local);
});

test("pushes to a peer holding commits this folder lacks ask to pull first and change nothing", async t => {
  const f = await checkouts(t);
  const { integrated, port } = recording(f);
  const result = await f.observe(port).transfer({ action: "push", location: own, peer });
  assert.equal(result.kind, "blocked");
  assert.match(result.kind === "blocked" ? result.reason : "", /^Pull first/u);
  assert.deepEqual(integrated, []);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), f.incoming);
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), f.local);
});

test("pushes wait, before fetching anything, while the upstream or any other folder holds commits to pull", async t => {
  const h = harness(undefined, true);
  h.sync.observe(own, () => undefined);
  t.after(() => h.sync.dispose());
  const push = async () => {
    await settled();
    const result = await h.sync.transfer({ action: "push", location: own, peer });
    return result.kind === "blocked" ? result.reason : result.kind;
  };
  h.emit(own, { branch: "main", head: sha("a"), upstream: { name: "origin/main", ahead: 3, behind: 2 }, peers: [] });
  assert.equal(await push(), "Pull first: origin/main has 2 commits this folder lacks.");

  // The copy's tip is already fetched here, so observing it starts no tracking fetch either.
  h.emit(own, { branch: "main", head: sha("a"), upstream: { name: "origin/main", ahead: 3, behind: 0 },
    peers: [{ ...desktopCopy, tip: sha("c"), ahead: 0, behind: 1 }] });
  h.emit(desktopCopy, { branch: "main", head: sha("c"), peers: [] });
  assert.equal(await push(), "Pull first: desktop:/desktop/workbench-copy has 1 commit this folder lacks.");
  assert.deepEqual(h.fetches, []);
});

/** Leaves the server holding desktop's commit, then rewrites it on desktop as a rebase would. */
async function rewrittenCopy(f: Awaited<ReturnType<typeof checkouts>>) {
  await f.git(server, "fetch", f.roots.get(desktop)!, "main");
  await f.git(server, "reset", "--hard", f.local);
  await f.git(desktop, "commit", "--amend", "-m", "local, rebased");
  return await f.git(desktop, "rev-parse", "HEAD");
}

test("force pushes replace a peer's rewritten copies with this folder's branch", async t => {
  const f = await checkouts(t);
  const rewritten = await rewrittenCopy(f);
  const { integrated, port } = recording(f);
  const result = await f.observe(port).transfer({ action: "push", location: own, peer, force: true });
  assert.equal(result.kind, "applied", result.kind === "blocked" ? result.reason : undefined);
  assert.deepEqual(integrated, [server]);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), rewritten);
  assert.equal(await f.git(server, "status", "--porcelain"), "");
});

test("force pushes refuse a peer holding a commit this folder has no equivalent of, changing nothing", async t => {
  const f = await checkouts(t);
  await rewrittenCopy(f);
  const serverHead = await f.commit(server, "server-only.txt", "made on the server");
  const result = await f.observe().transfer({ action: "push", location: own, peer, force: true });
  assert.equal(result.kind, "blocked");
  assert.match(result.kind === "blocked" ? result.reason : "", /Pull first: this folder has 1 commit/u);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), serverHead);
});

test("a lost integration acknowledgement is uncertain and retry converges from actual ancestry", async t => {
  const f = await checkouts(t);
  let drop = true;
  const sync = f.observe({
    fetch: f.relay.fetch.bind(f.relay),
    inspect: f.relay.inspect.bind(f.relay),
    integrate: async (...args) => {
      const result = await f.relay.integrate(...args);
      if (drop && result.kind === "applied") {
        drop = false;
        throw new Error("Connection closed after apply.");
      }
      return result;
    },
  });
  const result = await sync.transfer({ action: "pull", location: own, peer, mode: "merge" });
  assert.equal(result.kind, "blocked");
  assert.equal(result.kind === "blocked" && result.progress, "uncertain");
  const merged = await f.git(desktop, "rev-parse", "HEAD");
  assert.notEqual(merged, f.local);
  assert.equal((await sync.transfer({ action: "pull", location: own, peer, mode: "merge" })).kind, "current");
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), merged);
});

test("an older peer is detected before either branch is changed", async t => {
  const f = await checkouts(t);
  await f.git(server, "fetch", f.roots.get(desktop)!, "main");
  await f.git(server, "reset", "--hard", `${f.local}^`);
  const base = await f.git(server, "rev-parse", "HEAD");
  const sync = f.observe({
    fetch: f.relay.fetch.bind(f.relay),
    inspect: async (...args) => {
      if (args[0].daemonId === server) throw new GitPeerUnsupportedError("Update the peer.");
      return f.relay.inspect(...args);
    },
    integrate: async () => assert.fail("No mutation before both daemons support guarded integration."),
  });
  const result = await sync.transfer({ action: "push", location: own, peer });
  assert.equal(result.kind, "blocked");
  assert.equal(result.kind === "blocked" && result.progress, "none");
  assert.equal(await f.git(desktop, "rev-parse", "HEAD"), f.local);
  assert.equal(await f.git(server, "rev-parse", "HEAD"), base);
});

test("peers are the other daemons' visible folders, fetched once per peer HEAD even when a fetch fails", async () => {
  const { sync, fetches, emit } = harness();
  const handle = sync.observe(own, () => undefined);
  emit(own, { branch: "main", head: sha("a"), peers: [{ ...peer, tip: null, ahead: 0, behind: 0 }] });
  emit(peer, { branch: "main", head: sha("b"), peers: [] });
  assert.deepEqual(handle.read().data?.peers.map(item => [item.projectId, item.state]), [[peer.projectId, "pending"]]);
  assert.equal(fetches.length, 1);
  assert.deepEqual([fetches[0].sender, fetches[0].receiver], [peer, own]);

  emit(peer, { branch: "main", head: sha("b"), peers: [] });
  assert.equal(fetches.length, 1);
  fetches[0].settle(new Error("server dropped the stream"));
  await settled();
  assert.equal(handle.read().data?.peers[0]?.state, "failed");
  emit(peer, { branch: "main", head: sha("b"), peers: [] });
  assert.equal(fetches.length, 1);

  emit(peer, { branch: "main", head: sha("c"), peers: [] });
  assert.equal(fetches.length, 2);
  fetches[1].settle();
  await settled();
  emit(own, { branch: "main", head: sha("a"), peers: [{ ...peer, tip: sha("c"), ahead: 1, behind: 2 }] });
  assert.deepEqual(handle.read().data?.peers.map(({ state, ahead, behind }) => ({ state, ahead, behind })),
    [{ state: "current", ahead: 1, behind: 2 }]);
  handle.release();
});

test("another checkout on the same daemon is a peer, while worktrees of this checkout are not", () => {
  const { sync, emit } = harness(undefined, true);
  const handle = sync.observe(own, () => undefined);
  emit(own, { branch: "main", head: sha("a"), peers: [] });
  assert.deepEqual(handle.read().data?.peers.map(item => item.projectId), [peer.projectId, desktopCopy.projectId]);
  handle.release();
});

test("a peer daemon predating peer transfers reads as unsupported, and other branches are never fetched", async () => {
  const { sync, fetches, emit } = harness();
  const handle = sync.observe(own, () => undefined);
  emit(own, { branch: "main", head: sha("a"), peers: [{ ...peer, tip: null, ahead: 0, behind: 0 }] });
  emit(peer, { branch: "feature", head: sha("b"), peers: [] });
  assert.equal(handle.read().data?.peers[0]?.state, "otherBranch");
  assert.equal(fetches.length, 0);

  emit(peer, { branch: "main", head: sha("b"), peers: [] });
  fetches[0].settle(new GitPeerUnsupportedError("Update Workbench on server to sync with it."));
  await settled();
  assert.equal(handle.read().data?.peers[0]?.state, "unsupported");
  handle.release();
});
