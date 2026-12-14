/* No production exports. Protects that an upload reaches its thread's store whole and is refused before reading when malformed or too large. */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Readable } from "node:stream";
import test from "node:test";
import ThreadFileUploadRoute from "./ThreadFileUploadRoute";

async function serve(receive: ConstructorParameters<typeof ThreadFileUploadRoute>[0]) {
  const route = new ThreadFileUploadRoute(receive);
  const server = http.createServer((request, response) => { void route.handleHttpRequest(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const UPLOAD = "40000000-0000-4000-8000-000000000001";

async function text(body: Readable) {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

test("an upload streams its body to the thread's store and answers the saved path", async () => {
  const received: unknown[] = [];
  const { origin, close } = await serve(async (threadId, uploadId, name, body) => {
    received.push({ threadId, uploadId, name, body: await text(body) });
    return { name, path: `/files/${name}`, bytes: 3 };
  });
  try {
    const response = await fetch(`${origin}/?threadId=t1&uploadId=${UPLOAD}&name=repo.zip`, { method: "PUT", body: "zip" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { name: "repo.zip", path: "/files/repo.zip" });
    assert.deepEqual(received, [{ threadId: "t1", uploadId: UPLOAD, name: "repo.zip", body: "zip" }]);
  } finally { await close(); }
});

test("a malformed or oversized upload is refused without reaching the store", async () => {
  let calls = 0;
  const { origin, close } = await serve(async () => { calls += 1; throw new Error("unexpected"); });
  try {
    assert.equal((await fetch(`${origin}/?threadId=t1&uploadId=not-a-uuid&name=a`, { method: "PUT", body: "x" })).status, 400);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request(`${origin}/?threadId=t1&uploadId=${UPLOAD}&name=a`, {
        method: "PUT", headers: { "content-length": String(1024 * 1024 * 1024 + 1) },
      }, response => { resolve(response.statusCode); response.resume(); request.destroy(); });
      request.on("error", reject);
      request.flushHeaders();
    });
    assert.equal(status, 413);
    assert.equal(calls, 0);
  } finally { await close(); }
});
