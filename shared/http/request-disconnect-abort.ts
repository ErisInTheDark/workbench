/*
 * Exports:
 * - requestDisconnectAbort: an abort controller that fires when an HTTP caller leaves before its response was answered;
 *   owners may abort it for their own reasons too.
 */
import type http from "node:http";

export function requestDisconnectAbort(request: http.IncomingMessage, response: http.ServerResponse, reason: string) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error(reason));
  request.once("aborted", abort);
  response.once("close", () => {
    if (!response.writableEnded) abort();
  });
  return controller;
}
