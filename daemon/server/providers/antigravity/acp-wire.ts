/*
 * Exports:
 * - AcpRequestError: a JSON-RPC error answer, with its code.
 * - AcpWireRead/AcpInbound/AcpWire: the raw JSON-RPC stdio endpoint of one `agy acp` process, which the harness owns, and the
 *   ordered messages it buffers.
 */

export class AcpRequestError extends Error {
  constructor(readonly method: string, readonly code: number, readonly detail: string, readonly data: unknown = null) {
    super(`agy ${method} failed (${code}): ${detail}`);
    this.name = "AcpRequestError";
  }
}

export type AcpWireRead<T> = { kind: "value"; value: T } | { kind: "end" } | { kind: "paused" };

/**
 * One agent message, in arrival order. Requests carry the id their answer must echo; `answered` marks where an answer to one of
 * Workbench's requests arrived, so a reader knows every update agy sent before it.
 */
export type AcpInbound =
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "request"; id: number | string; method: string; params: unknown }
  | { kind: "answered"; id: number };

/** The harness-owned JSON-RPC endpoint; it outlives bridge generations, so it knows nothing about ACP semantics. */
export interface AcpWire {
  /** Write a request and return its id; its answer waits in the wire until `answer` takes it. */
  send(method: string, params: unknown): number;
  notify(method: string, params: unknown): void;
  /** The answer to a sent request: its result, or a thrown AcpRequestError. Aborting returns `paused` and keeps the answer. */
  answer(id: number, signal: AbortSignal): Promise<AcpWireRead<unknown>>;
  /** Next buffered agent message; aborting returns `paused` without consuming one. */
  read(signal: AbortSignal): Promise<AcpWireRead<AcpInbound>>;
  respond(id: number | string, outcome: { result: unknown } | { error: { code: number; message: string } }): void;
}
