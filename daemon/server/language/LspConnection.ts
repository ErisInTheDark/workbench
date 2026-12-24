/*
 * Exports:
 * - LspConnectionOptions: the server command and the handlers for what the server asks and tells.
 * - LspResponseError: a JSON-RPC error answer either way (`methodNotFound` for requests the client does not serve).
 * - default LspConnection: own one language server process speaking JSON-RPC with `Content-Length` framing over stdio:
 *   requests both ways, notifications, cancellation, and retiring the process tree.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { killProcessTreeAsync } from "../process-helpers";

export interface LspConnectionOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A server-to-client request; a throw answers it with an internal error. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  onStderr(text: string): void;
  /** Once, when the process is gone; `error` unless it closed after `shutdown`. */
  onClose(error: Error | null): void;
}

export class LspResponseError extends Error {
  override readonly name = "LspResponseError";
  constructor(readonly code: number, message: string) { super(message); }

  static methodNotFound(method: string) { return new LspResponseError(METHOD_NOT_FOUND, `Method not supported: ${method}`); }
}

const HEADER_END = Buffer.from("\r\n\r\n");
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
const REQUEST_CANCELLED = -32800;

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

type Message = { id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };

function isMessage(value: unknown): value is Message {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export default class LspConnection {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  #closed = false;
  #shuttingDown = false;
  readonly #exited: Promise<void>;

  constructor(private readonly options: LspConnectionOptions) {
    // Its own process group off Windows, so retiring the tree reaches the servers it hosts.
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true, detached: process.platform !== "win32",
    });
    this.#child = child;
    this.#exited = new Promise(resolve => child.once("close", (code, signal) => {
      this.#close(this.#shuttingDown && code === 0 ? null
        : new Error(`Language server exited unexpectedly (${code ?? signal ?? "unknown"}).`));
      resolve();
    }));
    child.once("error", error => this.#close(new Error(`Language server could not run: ${error.message}`)));
    child.stdin.on("error", () => this.#close(new Error("Language server input closed.")));
    child.stdout.on("data", (chunk: Buffer) => this.#read(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => options.onStderr(text));
  }

  get closed() { return this.#closed; }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Language server is not running."));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(id);
        this.notify("$/cancelRequest", { id });
        reject(new LspResponseError(REQUEST_CANCELLED, "Language request cancelled."));
      };
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener("abort", abort, { once: true });
      this.#pending.set(id, {
        resolve: result => { signal?.removeEventListener("abort", abort); resolve(result); },
        reject: error => { signal?.removeEventListener("abort", abort); reject(error); },
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    if (!this.#closed) this.#send({ jsonrpc: "2.0", method, params });
  }

  /** `shutdown` then `exit`; a server that does not leave within `deadlineMs` has its tree retired. */
  async shutdown(deadlineMs: number) {
    if (this.#closed) return;
    this.#shuttingDown = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), deadlineMs); });
    try {
      const left = await Promise.race([
        this.request("shutdown", null).then(() => { this.notify("exit", null); return this.#exited; }).catch(() => undefined),
        deadline,
      ]);
      if (left === "late" || !this.#closed) await this.kill();
    } finally {
      clearTimeout(timer);
    }
  }

  async kill() {
    if (this.#child.exitCode === null && this.#child.signalCode === null) await killProcessTreeAsync(this.#child.pid);
    await this.#exited;
  }

  #send(message: object) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.#child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  #read(chunk: Buffer) {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    for (;;) {
      const headerEnd = this.#buffer.indexOf(HEADER_END);
      if (headerEnd < 0) return;
      const length = /content-length:\s*(\d+)/iu.exec(this.#buffer.subarray(0, headerEnd).toString("ascii"))?.[1];
      const bytes = length === undefined ? NaN : Number(length);
      if (!Number.isSafeInteger(bytes) || bytes > MAX_MESSAGE_BYTES) {
        this.#close(new Error("Language server sent an unreadable message header."));
        void this.kill();
        return;
      }
      const start = headerEnd + HEADER_END.length;
      if (this.#buffer.length < start + bytes) return;
      const body = this.#buffer.subarray(start, start + bytes).toString("utf8");
      this.#buffer = this.#buffer.subarray(start + bytes);
      let message: unknown;
      try { message = JSON.parse(body); } catch { continue; }
      if (isMessage(message)) this.#dispatch(message);
    }
  }

  #dispatch(message: Message) {
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) {
        this.options.onNotification(message.method, message.params);
        return;
      }
      const id = message.id;
      this.options.onRequest(message.method, message.params).then(
        result => this.#send({ jsonrpc: "2.0", id, result: result ?? null }),
        (error: unknown) => this.#send({ jsonrpc: "2.0", id, error: error instanceof LspResponseError
          ? { code: error.code, message: error.message }
          : { code: INTERNAL_ERROR, message: error instanceof Error ? error.message : "Request failed." } }),
      );
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error) {
      pending.reject(new LspResponseError(typeof message.error.code === "number" ? message.error.code : INTERNAL_ERROR,
        typeof message.error.message === "string" ? message.error.message : "Language request failed."));
    } else {
      pending.resolve(message.result);
    }
  }

  #close(error: Error | null) {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(error ?? new Error("Language server closed."));
    this.#pending.clear();
    this.options.onClose(error);
  }
}
