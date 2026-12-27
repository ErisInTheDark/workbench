/* Exports: none; tests protect joined peer fetches, tip-only receives, older-daemon detection and clone streaming, submodules included. */
import assert from "node:assert/strict";
import test from "node:test";
import { DaemonIdSchema, ProjectIdSchema, type DaemonId } from "workbench-shared/workbench/identity";
import {
  GIT_PEER_CLONE_MANIFEST_HEADER, GIT_PEER_CLONE_SUBMODULES_HEADER, GIT_PEER_NO_BUNDLE_HEADER, GIT_PEER_TIP_HEADER,
} from "workbench-shared/workbench/git/git-peer-contracts";
import WorkbenchGitPeerRelay, { GitPeerUnsupportedError } from "./WorkbenchGitPeerRelay";

const desktop = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
const server = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002");
const receiver = { daemonId: desktop, projectId: ProjectIdSchema.parse("desktop-checkout") };
const sender = { daemonId: server, projectId: ProjectIdSchema.parse("server-checkout") };
const tip = "b".repeat(40);

function relay(answer: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const retained: string[] = [];
  const source = (id: DaemonId) => ({
    id, available: true, httpOrigin: `http://${id === desktop ? "desktop" : "server"}.test`,
    retain: () => { retained.push(id); return () => { retained.splice(retained.indexOf(id), 1); }; },
    subscribe: () => () => undefined,
    getSnapshot: () => ({ daemonId: id, hostname: id === desktop ? "desktop" : "server", connection: "current" as const,
      generation: 1, failure: null }),
  });
  const instance = new WorkbenchGitPeerRelay({
    sources: { get: source },
    fetcher: (async (input: URL, init: RequestInit) => {
      calls.push({ url: input, init });
      return await answer(input, init);
    }) as typeof fetch,
  });
  return { instance, calls, retained };
}

test("concurrent fetches of one branch join, and a sender with nothing new records its tip without a bundle", async () => {
  let releaseHaves!: () => void;
  const havesGate = new Promise<void>(resolve => { releaseHaves = resolve; });
  const { instance, calls, retained } = relay(async url => {
    if (url.pathname.endsWith("/haves")) {
      await havesGate;
      return Response.json({ haves: [tip] });
    }
    if (url.pathname.endsWith("/bundle")) return new Response(null, { status: 204, headers: { [GIT_PEER_TIP_HEADER]: tip } });
    return Response.json({ tip });
  });
  const first = instance.fetch(sender, receiver, "main");
  const second = instance.fetch(sender, receiver, "main");
  assert.equal(first, second);
  releaseHaves();
  assert.equal(await first, tip);
  assert.deepEqual(calls.map(call => call.url.pathname), ["/daemon/git-peer/haves", "/daemon/git-peer/bundle", "/daemon/git-peer/receive"]);
  const receive = calls[2];
  assert.equal(new Headers(receive.init.headers).get(GIT_PEER_NO_BUNDLE_HEADER), "1");
  assert.equal(receive.init.body, undefined);
  assert.deepEqual(retained, []);
});

test("a daemon without peer routes is reported as needing an update", async () => {
  const { instance } = relay(() => new Response(null, { status: 404 }));
  await assert.rejects(instance.fetch(sender, receiver, "main"), GitPeerUnsupportedError);
});

test("a clone streams the sender's bundle and manifest into the receiver, and a refusal ends the sender's stream", async () => {
  let senderCancelled = false;
  const { instance, calls, retained } = relay(async (url, init) => {
    if (url.pathname.endsWith("/clone/bundle")) {
      const body = new ReadableStream<Uint8Array>({
        start: controller => controller.enqueue(new Uint8Array([1, 2, 3])),
        cancel: () => { senderCancelled = true; },
      });
      return new Response(body, { headers: { [GIT_PEER_CLONE_MANIFEST_HEADER]: "manifest" } });
    }
    assert.ok(init.body instanceof ReadableStream);
    return Response.json({ accepted: false, reason: "exists" });
  });
  const result = await instance.clone(sender, { daemonId: desktop, parentPath: "/projects", name: "workbench" });
  assert.deepEqual(result, { accepted: false, reason: "exists" });
  const receive = calls[1];
  assert.equal(receive.url.origin, "http://desktop.test");
  assert.equal(receive.url.pathname, "/daemon/git-peer/clone/receive");
  assert.deepEqual(Object.fromEntries([...receive.url.searchParams].filter(([key]) => key !== "wb-daemon")),
    { parentPath: "/projects", name: "workbench", manifest: "manifest" });
  assert.equal(senderCancelled, true);
  assert.deepEqual(retained, []);
});

test("an accepted clone then streams each submodule the sender lists into the copy, a failed one leaving the rest copying", async t => {
  t.mock.method(console, "error", () => undefined);
  const listed = Buffer.from(JSON.stringify(["public", "vendor/blitz", "public/docs"])).toString("base64url");
  const { instance, calls } = relay(async (url, init) => {
    if (url.pathname.endsWith("/clone/bundle")) {
      const { path } = JSON.parse(String(init.body)) as { path: string | null };
      return new Response(new Uint8Array([1]), { headers: {
        [GIT_PEER_CLONE_MANIFEST_HEADER]: `manifest-${path ?? "root"}`, ...path === null ? { [GIT_PEER_CLONE_SUBMODULES_HEADER]: listed } : {},
      } });
    }
    if (url.pathname.endsWith("/clone/receive")) return Response.json({ accepted: true, path: "/projects/copy", projectId: "copy" });
    if (url.searchParams.get("path") === "vendor/blitz") return Response.json({ error: "vendor/blitz already holds files." }, { status: 409 });
    return Response.json({ origin: null });
  });
  const result = await instance.clone(sender, { daemonId: desktop, parentPath: "/projects", name: "copy" });
  assert.deepEqual(result, { accepted: true, path: "/projects/copy", projectId: "copy" });
  const into = calls.filter(call => call.url.pathname === "/daemon/git-peer/clone/into").map(call => ({
    origin: call.url.origin, projectId: call.url.searchParams.get("projectId"), path: call.url.searchParams.get("path"),
    manifest: call.url.searchParams.get("manifest"),
  }));
  assert.deepEqual(into, ["public", "vendor/blitz", "public/docs"].map(nested => ({
    origin: "http://desktop.test", projectId: "copy", path: nested, manifest: `manifest-${nested}`,
  })));
});

test("inspection rejects missing ancestry rather than inventing mutation inputs", async t => {
  const diagnostics = t.mock.method(console, "warn", () => undefined);
  const { instance } = relay(() => Response.json({ head: tip }));
  await assert.rejects(instance.inspect(receiver, sender, "main"), /invalid peer transfer response/u);
  assert.ok(diagnostics.mock.callCount());
});
