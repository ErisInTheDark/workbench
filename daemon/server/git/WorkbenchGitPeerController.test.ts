/*
 * Exports: none; tests protect peer HTTP conformance, rejection of unpinned mutations, and clone, ungranted arc
 * transfer and ungranted mirror install refusals before any bundle byte.
 */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { createServer } from "node:http";
import test from "node:test";

import WorkbenchGitPeerController from "./WorkbenchGitPeerController";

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
