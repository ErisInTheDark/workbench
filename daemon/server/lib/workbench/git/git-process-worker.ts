/*
 * No exports. Worker-thread side of GitProcessHost: spawns git, returns its output (or streams it, for sessions fed
 * through an open stdin), and kills it on request, so process creation (synchronous CreateProcess on Windows) never
 * runs on the daemon event loop. Children finish from their exit once their output goes quiet, since another process can
 * inherit a pipe handle and hold it open indefinitely.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { parentPort } from "node:worker_threads";
import type { GitProcessEnvironmentDelta, GitProcessWorkerRequest, GitProcessWorkerEvent } from "./GitProcessHost";

const port = parentPort;
if (!port) throw new Error("git-process-worker must run inside a worker thread.");

const children = new Map<number, ChildProcessWithoutNullStreams>();

/**
 * Git's default fsync set leaves refs unflushed, so a crash can zero-fill a ref Workbench state hangs from. `committed`
 * flushes objects and refs before Git exits; `batch` keeps loose-object flushing to one disk flush per command.
 */
const DURABLE_WRITES = ["-c", "core.fsync=committed", "-c", "core.fsyncMethod=batch"];

/** Quiet time after exit before stdio counts as drained; the dead writer's remaining output is already in the pipe. */
const EXITED_PIPE_QUIET_MS = 1_000;

/**
 * `close` waits for stdio EOF, which never comes while a process spawned concurrently on another thread holds an
 * inherited pipe handle. Ending the streams after a quiet exit lets `close` fire with the real exit code.
 */
function settleAfterExit(child: ChildProcessWithoutNullStreams, id: number, args: readonly string[]) {
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      post({
        kind: "warning", id, subject: `git ${args.join(" ").slice(0, 200)}`,
        detail: "exited but another process still holds its output pipes; finishing from its exit",
      });
      child.stdout.destroy();
      child.stderr.destroy();
    }, EXITED_PIPE_QUIET_MS);
  };
  child.once("exit", () => {
    arm();
    child.stdout.on("data", arm);
    child.stderr.on("data", arm);
  });
  child.once("close", () => clearTimeout(timer));
}

function post(event: GitProcessWorkerEvent, transfer: ArrayBuffer[] = []) {
  port!.postMessage(event, transfer);
}

function bytes(chunk: Buffer) {
  const copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy;
}

function environment(delta: GitProcessEnvironmentDelta) {
  const keys = Object.keys(delta);
  if (!keys.length) return process.env;
  const env = { ...process.env };
  for (const key of keys) {
    const value = delta[key];
    if (value === null || value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Runs a command to completion, or (`open`) keeps its stdin open and streams its stdout back as it arrives. */
function start(request: Extract<GitProcessWorkerRequest, { kind: "open" | "run" }>) {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn("git", [...DURABLE_WRITES, ...request.args], {
      cwd: request.cwd, env: environment(request.env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
  } catch (error) {
    post({ kind: "spawnError", id: request.id, message: error instanceof Error ? error.message : String(error) });
    return;
  }
  children.set(request.id, child);
  settleAfterExit(child, request.id, request.args);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let size = 0;
  let overflow = false;
  child.stdout.on("data", (chunk: Buffer) => {
    if (request.kind === "open") {
      const data = bytes(chunk);
      post({ kind: "chunk", id: request.id, data }, [data.buffer as ArrayBuffer]);
      return;
    }
    size += chunk.byteLength;
    if (size > request.maxBuffer) {
      overflow = true;
      child.kill();
      return;
    }
    stdout.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => { stderr.push(chunk); });
  child.once("error", error => {
    children.delete(request.id);
    post({ kind: "spawnError", id: request.id, message: error.message });
  });
  child.once("close", (code, signal) => {
    if (!children.delete(request.id)) return;
    const out = bytes(Buffer.concat(stdout));
    post({
      kind: "result", id: request.id, code, signal, overflow,
      stdout: out, stderr: Buffer.concat(stderr).toString("utf8"),
    }, [out.buffer as ArrayBuffer]);
  });
  child.stdin.on("error", () => { /* An early-exiting git closes stdin; its exit code reports the failure. */ });
  if (request.kind === "run") child.stdin.end(request.input ?? undefined);
}

port.on("message", (request: GitProcessWorkerRequest) => {
  if (request.kind === "run" || request.kind === "open") start(request);
  else if (request.kind === "write") children.get(request.id)?.stdin.write(request.input);
  else if (request.kind === "end") children.get(request.id)?.stdin.end();
  else if (request.kind === "kill") children.get(request.id)?.kill();
});
