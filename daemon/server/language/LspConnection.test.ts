/*
 * No production exports. Protects JSON-RPC framing over a real child process: split messages, both request directions, close.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import LspConnection, { LspResponseError } from "./LspConnection";

const SERVER = path.join(import.meta.dirname, "fake-language-server.test.fixtures.mjs");

function connect(onRequest: (method: string, params: unknown) => Promise<unknown> = async method => { throw LspResponseError.methodNotFound(method); }) {
  let closed!: (error: Error | null) => void;
  const close = new Promise<Error | null>(resolve => { closed = resolve; });
  let heard!: (params: unknown) => void;
  const settings = new Promise<unknown>(resolve => { heard = resolve; });
  const connection = new LspConnection({
    command: process.execPath, args: [SERVER], cwd: import.meta.dirname, env: process.env,
    onRequest, onNotification: (method, params) => { if (method === "test/settings") heard(params); },
    onStderr: () => {}, onClose: error => closed(error),
  });
  return { connection, close, settings };
}

test("a message split mid-character arrives whole", async () => {
  const { connection, close } = connect();
  const answer = connection.request("test/split", null);
  connection.notify("test/continue", null);
  assert.deepEqual(await answer, { text: "é split ✓" });
  await connection.shutdown(5_000);
  assert.equal(await close, null);
});

test("server requests are answered, unknown ones with method-not-found, and errors come back typed", async () => {
  const asked: string[] = [];
  const { connection, settings } = connect(async (method, params) => {
    asked.push(method);
    if (method === "dxlint/settings") return (params as { sections: string[] }).sections.map(() => ({ defaults: {}, explicit: {} }));
    throw LspResponseError.methodNotFound(method);
  });
  await connection.request("initialize", {});
  connection.notify("initialized", {});
  assert.deepEqual(await settings, [{ defaults: {}, explicit: {} }, { defaults: {}, explicit: {} }]);
  assert.deepEqual(asked, ["dxlint/settings"]);
  await assert.rejects(connection.request("no/such", null), (error: unknown) => error instanceof LspResponseError && error.code === -32601);
  await connection.shutdown(5_000);
});

test("a server that dies rejects what is pending and reports why", async () => {
  const { connection, close } = connect();
  const pending = assert.rejects(connection.request("test/split", null));
  await connection.kill();
  await pending;
  assert.match((await close)?.message ?? "", /exited unexpectedly/u);
  await assert.rejects(connection.request("test/state", null), /not running/u);
});
