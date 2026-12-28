/*
 * No production exports. Tests protect the harness wire of one `agy acp` process: ndjson requests numbered from t3code's first id,
 * answers correlated by id across split and CRLF chunks, errors raised as AcpRequestError, agent messages buffered in order with
 * answer markers, and agy's sign-in link (outside JSON-RPC framing) reaching its listener.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { AcpRequestError } from "./acp-wire";
import { ANTIGRAVITY_AUTH_URL_PREFIX, AntigravityProcess } from "./AntigravitySessionHost";

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined,
  });
  const written: string[] = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => written.push(...chunk.split("\n").filter(Boolean)));
  return { child, written, agy: (text: string) => child.stdout.write(text) };
}

const signal = new AbortController().signal;
const settle = () => new Promise(resolve => setImmediate(resolve));

test("requests are framed as ndjson from t3code's first id, and answers find their request across split chunks", async () => {
  const { child, written, agy } = fakeChild();
  const wire = new AntigravityProcess("scope", child as never, () => {});
  const first = wire.send("initialize", { protocolVersion: 2 });
  const second = wire.send("session/new", { cwd: "C:/repo" });
  await settle();
  assert.equal(first, 2 ** 30);
  assert.deepEqual(written.map(line => JSON.parse(line)), [
    { jsonrpc: "2.0", id: first, method: "initialize", params: { protocolVersion: 2 } },
    { jsonrpc: "2.0", id: second, method: "session/new", params: { cwd: "C:/repo" } },
  ]);
  agy(`{"jsonrpc":"2.0","method":"session/update","params":{"n":1}}\r\n{"jsonrpc":"2.0","id":${second},"res`);
  agy(`ult":{"sessionId":"s"}}\n{"jsonrpc":"2.0","id":${first},"error":{"code":-32000,"message":"sign in"}}\n`);
  await settle();
  assert.deepEqual(await wire.answer(second, signal), { kind: "value", value: { sessionId: "s" } });
  await assert.rejects(wire.answer(first, signal), (error: unknown) => error instanceof AcpRequestError && error.code === -32000);
  assert.deepEqual(await wire.read(signal), { kind: "value", value: { kind: "notification", method: "session/update", params: { n: 1 } } });
});

test("agent messages buffer in arrival order with markers where answers arrived", async () => {
  const { child, agy } = fakeChild();
  const wire = new AntigravityProcess("scope", child as never, () => {});
  const id = wire.send("session/prompt", {});
  agy(`{"jsonrpc":"2.0","method":"session/update","params":{}}\n`);
  agy(`{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{}}\n`);
  agy(`{"jsonrpc":"2.0","id":${id},"result":{"stopReason":"end_turn"}}\n`);
  await settle();
  const kinds = [];
  for (let index = 0; index < 3; index += 1) {
    const read = await wire.read(signal);
    if (read.kind === "value") kinds.push(read.value.kind === "answered" ? `answered:${read.value.id}` : `${read.value.kind}:${read.value.method}`);
  }
  assert.deepEqual(kinds, ["notification:session/update", "request:session/request_permission", `answered:${id}`]);
});

test("agy's sign-in link reaches its listener from outside JSON-RPC framing", async () => {
  const { child, agy } = fakeChild();
  const wire = new AntigravityProcess("scope", child as never, () => {});
  const urls: string[] = [];
  wire.onAuthorizationUrl(url => urls.push(url));
  agy(`${ANTIGRAVITY_AUTH_URL_PREFIX}https://accounts.google.com/o/oauth2/auth?x=1\n`);
  child.stderr.write(`${ANTIGRAVITY_AUTH_URL_PREFIX}not a url\n`);
  await settle();
  assert.deepEqual(urls, ["https://accounts.google.com/o/oauth2/auth?x=1"]);
});

test("a process that ends answers every waiting reader with its end", async () => {
  const { child } = fakeChild();
  const wire = new AntigravityProcess("scope", child as never, () => {});
  const id = wire.send("session/prompt", {});
  const waiting = wire.answer(id, signal);
  child.emit("close");
  assert.deepEqual(await waiting, { kind: "end" });
  assert.deepEqual(await wire.read(signal), { kind: "end" });
});
