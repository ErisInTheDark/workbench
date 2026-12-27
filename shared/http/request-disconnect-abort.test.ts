/*
 * Exports: none; tests protect disconnect aborts: a caller leaving after the response ended but before it was
 * delivered aborts, and a fully delivered response never does.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { Socket, type AddressInfo } from "node:net";
import test from "node:test";

import { requestDisconnectAbort } from "./request-disconnect-abort";

test("a caller leaving after the response ended but before it was delivered aborts the request", () => {
  // Without a socket the ended body is never flushed, as for a caller that stopped reading; its close is the hang-up.
  const request = new http.IncomingMessage(new Socket());
  const response = new http.ServerResponse(request);
  const { signal } = requestDisconnectAbort(request, response, "caller left");
  response.end("never delivered\n");
  response.emit("close");
  assert.equal(signal.aborted, true);
});

test("a fully delivered response never aborts", async t => {
  let settle!: (aborted: boolean) => void;
  const closed = new Promise<boolean>(resolve => { settle = resolve; });
  const server = http.createServer((request, response) => {
    const { signal } = requestDisconnectAbort(request, response, "caller left");
    response.once("close", () => settle(signal.aborted));
    response.end("done\n");
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  await new Promise<void>((resolve, reject) => http.get(url, response => {
    response.resume();
    response.once("end", resolve);
  }).once("error", reject));
  assert.equal(await closed, false);
});
