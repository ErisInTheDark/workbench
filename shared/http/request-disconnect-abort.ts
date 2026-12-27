/*
 * Exports:
 * - requestDisconnectAbort: an abort controller that fires when an HTTP caller leaves before its response was delivered,
 *   even one already ended; owners may abort it for their own reasons too.
 */
import type http from "node:http";

export function requestDisconnectAbort(request: http.IncomingMessage, response: http.ServerResponse, reason: string) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error(reason));
  request.once("aborted", abort);
  // `writableFinished` reads true once a destroyed socket detaches, so only a seen `finish` proves delivery.
  let delivered = false;
  response.once("finish", () => { delivered = true; });
  response.once("close", () => {
    if (!delivered) abort();
  });
  return controller;
}
