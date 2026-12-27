/*
 * Exports: none; tests protect peer HTTP conformance, rejection of unpinned mutations, submodule copies, and clone,
 * ungranted arc transfer and ungranted mirror install refusals before any bundle byte.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { GIT_PEER_CLONE_MANIFEST_HEADER, GIT_PEER_CLONE_SUBMODULES_HEADER } from "workbench-shared/workbench/git/git-peer-contracts";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

import WorkbenchGitPeerController from "./WorkbenchGitPeerController";

const execFileAsync = promisify(execFile);
const daemonId = "11111111-1111-4111-8111-111111111111";
const projectId = "project";
const peerProjectId = "peer-project";
const tip = "a".repeat(40);
const noMirrors = {
  haves: async () => assert.fail("no mirror here"),
  bundle: async () => assert.fail("no mirror here"),
  expects: () => false,
  receive: async () => assert.fail("no mirror here"),
};

test("peer HTTP inputs repair additive drift and isolated haves without inventing required identity", async context => {
  const warnings: string[] = [];
  const controller = new WorkbenchGitPeerController({
    resolveRoot: async () => null,
    transitions: {
      run: async <TValue>(_root: string, operation: () => Promise<TValue>) => await operation(),
      runMany: async <TValue>(_roots: readonly string[], operation: () => Promise<TValue>) => await operation(),
    },
    creation: { checkPlacement: async () => assert.fail("no clone here"), createWith: async () => assert.fail("no clone here") },
    rediscover: async () => undefined,
    authorizeArcSender: async () => assert.fail("no arc transfer here"),
    mirrors: noMirrors,
    log: entry => warnings.push(formatProcessLog(entry)),
  });
  const server = createServer((request, response) => void controller.handleHttpRequest(request, response));
  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const post = async (path: string, body?: object) => await fetch(`${origin}${path}`, {
    method: "POST",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

  const additive = await post("/daemon/git-peer/haves", {
    projectId,
    peer: { daemonId, projectId: peerProjectId, futurePeerField: true },
    branch: "main",
    futureRequestField: true,
  });
  assert.equal(additive.status, 409);
  assert.deepEqual(await additive.json(), { error: "This folder is not a Git checkout." });

  const repairedArray = await post("/daemon/git-peer/bundle", {
    projectId,
    branch: "main",
    haves: [tip, "not-a-commit", "b".repeat(40)],
  });
  assert.equal(repairedArray.status, 409);
  assert.deepEqual(await repairedArray.json(), { error: "This folder is not a Git checkout." });

  const additiveQuery = await post(
    `/daemon/git-peer/receive?projectId=${projectId}&peerDaemonId=${daemonId}&peerProjectId=${peerProjectId}&branch=main&tip=${tip}&future=true`,
  );
  assert.equal(additiveQuery.status, 409);
  assert.deepEqual(await additiveQuery.json(), { error: "This folder is not a Git checkout." });

  const invalidIdentity = await post("/daemon/git-peer/haves", {
    projectId,
    peer: { daemonId: "invalid", projectId: peerProjectId },
    branch: "main",
  });
  assert.equal(invalidIdentity.status, 400);
  assert.deepEqual(await invalidIdentity.json(), { error: "Peer request is invalid." });

  const unpinned = await post("/daemon/git-peer/integration/apply", {
    projectId, peer: { daemonId, projectId: peerProjectId }, branch: "main", mode: "merge",
  });
  assert.equal(unpinned.status, 400);
  const oldRoute = await post("/daemon/git-peer/integrate", {
    projectId, peer: { daemonId, projectId: peerProjectId }, branch: "main",
  });
  assert.equal(oldRoute.status, 404);

  assert.ok(warnings.some(message => message.includes("futurePeerField") && message.includes("futureRequestField")));
  assert.ok(warnings.some(message => message.includes("haves.1")));
  assert.ok(warnings.some(message => message.includes("future")));
});

test("a refused clone placement answers before reading any of the bundle", async context => {
  const controller = new WorkbenchGitPeerController({
    resolveRoot: async () => null,
    transitions: {
      run: async <TValue>(_root: string, operation: () => Promise<TValue>) => await operation(),
      runMany: async <TValue>(_roots: readonly string[], operation: () => Promise<TValue>) => await operation(),
    },
    creation: {
      checkPlacement: async () => ({ accepted: false, reason: "exists" }),
      createWith: async () => assert.fail("A refused placement must not create anything."),
    },
    rediscover: async () => undefined,
    authorizeArcSender: async () => assert.fail("no arc transfer here"),
    mirrors: noMirrors,
    log: entry => assert.fail(formatProcessLog(entry)),
  });
  const server = createServer((request, response) => void controller.handleHttpRequest(request, response));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const manifest = Buffer.from(JSON.stringify({
    identity: null, origin: "https://example.test/owner/repo.git", objectFormat: "sha1",
    head: { branch: "main", commit: tip }, upstream: "main",
  })).toString("base64url");
  // The bundle never ends, so the answer can only arrive if the receiver decided without reading it.
  const body = new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(16)) });
  const cancel = new AbortController();
  context.after(() => cancel.abort());
  const response = await fetch(`http://127.0.0.1:${address.port}/daemon/git-peer/clone/receive?${new URLSearchParams({
    parentPath: "/projects", name: "taken", manifest,
  })}`, { method: "POST", body, duplex: "half", signal: cancel.signal } as RequestInit);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: false, reason: "exists" });
});

test("a folder's clone lists its populated submodules, each of which copies into an empty folder of the copy", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-peer-submodule-clone-");
  context.after(async () => await temporary.dispose());
  const root = await realpath(temporary.path);
  const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  const sender = path.join(root, "sender");
  const inner = path.join(sender, "public");
  for (const repo of [sender, inner]) {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) await git(repo, "config", key!, value!);
  }
  await git(inner, "commit", "-q", "--allow-empty", "-m", "public base");
  await writeFile(path.join(sender, ".gitmodules"), "[submodule \"public\"]\n\tpath = public\n", "utf8");
  await git(sender, "add", ".gitmodules", "public");
  await git(sender, "commit", "-q", "-m", "add public");
  const receiver = path.join(root, "receiver");
  await git(root, "clone", "-q", sender, receiver);
  const roots: Record<string, string> = { sender, receiver };
  const controller = new WorkbenchGitPeerController({
    resolveRoot: async id => roots[id] ?? null,
    transitions: {
      run: async <TValue>(_root: string, operation: () => Promise<TValue>) => await operation(),
      runMany: async <TValue>(_roots: readonly string[], operation: () => Promise<TValue>) => await operation(),
    },
    creation: { checkPlacement: async () => assert.fail("no new project here"), createWith: async () => assert.fail("no new project here") },
    rediscover: async () => undefined,
    authorizeArcSender: async () => assert.fail("no arc transfer here"),
    mirrors: noMirrors,
    log: entry => assert.fail(formatProcessLog(entry)),
  });
  const server = createServer((request, response) => void controller.handleHttpRequest(request, response));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const bundle = async (nested: string | null) => await fetch(`${origin}/daemon/git-peer/clone/bundle`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId: "sender", path: nested }),
  });
  const into = async (manifest: string, body: ReadableStream<Uint8Array>, signal?: AbortSignal) => await fetch(`${origin}/daemon/git-peer/clone/into?${new URLSearchParams({
    projectId: "receiver", path: "public", manifest,
  })}`, { method: "POST", body, duplex: "half", signal } as RequestInit);

  const whole = await bundle(null);
  await whole.body?.cancel();
  assert.deepEqual(JSON.parse(Buffer.from(whole.headers.get(GIT_PEER_CLONE_SUBMODULES_HEADER) ?? "", "base64url").toString("utf8")), ["public"]);

  const nested = await bundle("public");
  const copied = await into(nested.headers.get(GIT_PEER_CLONE_MANIFEST_HEADER)!, nested.body!);
  assert.deepEqual(await copied.json(), { origin: null });
  const copy = path.join(receiver, "public");
  assert.equal(await git(copy, "rev-parse", "HEAD"), await git(inner, "rev-parse", "HEAD"));
  // An origin-less submodule gains the portable identity its copies share.
  assert.equal(await git(copy, "config", "workbench.identity"), await git(inner, "config", "workbench.identity"));

  // The bundle never ends, so a refusal can only arrive if the receiver decided without reading it.
  const cancel = new AbortController();
  context.after(() => cancel.abort());
  const never = new ReadableStream<Uint8Array>({ start: stream => stream.enqueue(new Uint8Array(16)) });
  const taken = await into(nested.headers.get(GIT_PEER_CLONE_MANIFEST_HEADER)!, never, cancel.signal);
  assert.equal(taken.status, 409);
});

for (const { label, route, idName } of [
  { label: "an arc transfer", route: "arc/receive", idName: "transferId" },
  { label: "a mirror install", route: "mirror/receive", idName: "sendId" },
]) test(`${label} from a thread without the folder grant is refused before reading any of the bundle`, async context => {
  const asked: unknown[] = [];
  const controller = new WorkbenchGitPeerController({
    resolveRoot: async () => assert.fail("An unapproved sender must not reach the folder."),
    transitions: {
      run: async <TValue>(_root: string, operation: () => Promise<TValue>) => await operation(),
      runMany: async <TValue>(_roots: readonly string[], operation: () => Promise<TValue>) => await operation(),
    },
    creation: { checkPlacement: async () => assert.fail("no clone here"), createWith: async () => assert.fail("no clone here") },
    rediscover: async () => undefined,
    authorizeArcSender: async (caller, folder) => { asked.push({ caller, folder }); return false; },
    mirrors: noMirrors,
    log: entry => assert.fail(formatProcessLog(entry)),
  });
  const server = createServer((request, response) => void controller.handleHttpRequest(request, response));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  // The bundle never ends, so the answer can only arrive if the receiver decided without reading it.
  const body = new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(16)) });
  const cancel = new AbortController();
  context.after(() => cancel.abort());
  const id = "22222222-2222-4222-8222-222222222222";
  const response = await fetch(`http://127.0.0.1:${address.port}/daemon/git-peer/${route}?${new URLSearchParams({
    projectId, peerDaemonId: daemonId, peerProjectId, [idName]: id, callerThreadId: "sender-thread",
  })}`, { method: "POST", body, duplex: "half", signal: cancel.signal } as RequestInit);
  assert.equal(response.status, 403);
  assert.deepEqual(asked, [{ caller: { daemonId, threadId: "sender-thread" }, folder: projectId }]);
});
