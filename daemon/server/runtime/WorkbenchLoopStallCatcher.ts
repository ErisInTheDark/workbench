/*
 * Exports:
 * - WorkbenchLoopStallCatch: what a stalled main thread was running when the watchdog paused it, or why it could not.
 * - WorkbenchLoopStallCatcherOptions: stall threshold, frames kept, cooldown between catches and the report port.
 * - default startLoopStallCatcher: a watchdog worker that, once the main thread's heartbeat stops for the threshold,
 *   pauses the main thread through its own inspector, reports the paused call stack and resumes it at once.
 */
import { Worker } from "node:worker_threads";

export type WorkbenchLoopStallCatch =
  | { kind: "caught"; stalledMs: number; frames: string[] }
  | { kind: "failed"; error: string };

export interface WorkbenchLoopStallCatcherOptions {
  stallMs: number;
  frames?: number;
  /** One catch per cooldown: pausing costs a debugger attach, and one stack per burst is enough to name it. */
  cooldownMs?: number;
  report(caught: WorkbenchLoopStallCatch): void;
}

const HEARTBEAT_MS = 100;

/**
 * Plain CommonJS so it runs before any TypeScript loader exists in the worker. The main thread only ticks a shared
 * counter; everything else (detection, inspector, formatting) happens here, off the stalled thread. A pause requested
 * while JS runs lands inside that JS; one requested during native work lands where control returns to JS.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { Session } = require("node:inspector");
const beats = new Int32Array(workerData.buffer);
let last = Atomics.load(beats, 0);
let changedAt = Date.now();
let busy = false;
let quietUntil = 0;
let session = null;
const short = url => url.replace(/^file:\\/\\/\\/?/, "").replace(/.*[\\\\/](daemon|shared|node_modules|package|app)[\\\\/]/, "$1/");
// Frames name scripts by id; enabling the debugger replays every script's url, which is where the ids resolve.
const scripts = new Map();
setInterval(() => {
  const now = Date.now();
  const current = Atomics.load(beats, 0);
  if (current !== last) { last = current; changedAt = now; return; }
  if (busy || now < quietUntil || now - changedAt < workerData.stallMs) return;
  busy = true;
  const stalledSince = changedAt;
  const finish = message => {
    parentPort.postMessage(message);
    busy = false;
    quietUntil = Date.now() + workerData.cooldownMs;
  };
  try {
    if (!session) {
      session = new Session();
      session.connectToMainThread();
      session.on("Debugger.scriptParsed", ({ params }) => { if (params.url) scripts.set(params.scriptId, params.url); });
    }
    session.once("Debugger.paused", ({ params }) => {
      const frames = params.callFrames.slice(0, workerData.frames).map(frame => {
        const url = frame.url || scripts.get(frame.location.scriptId) || "";
        return (frame.functionName || "(anonymous)") + " " + short(url) + ":" + (frame.location.lineNumber + 1);
      });
      const stalledMs = Date.now() - stalledSince;
      session.post("Debugger.resume", () => session.post("Debugger.disable", () => finish({ kind: "caught", stalledMs, frames })));
    });
    session.post("Debugger.enable", error => {
      if (error) return finish({ kind: "failed", error: String(error.message || error) });
      session.post("Debugger.pause", pauseError => { if (pauseError) finish({ kind: "failed", error: String(pauseError.message || pauseError) }); });
    });
  } catch (error) {
    finish({ kind: "failed", error: String(error && error.message || error) });
  }
}, ${HEARTBEAT_MS});
`;

export default function startLoopStallCatcher(options: WorkbenchLoopStallCatcherOptions) {
  const buffer = new SharedArrayBuffer(4);
  const beats = new Int32Array(buffer);
  const heartbeat = setInterval(() => { Atomics.add(beats, 0, 1); }, HEARTBEAT_MS);
  heartbeat.unref();
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { buffer, cooldownMs: options.cooldownMs ?? 30_000, frames: options.frames ?? 14, stallMs: options.stallMs },
  });
  worker.unref();
  worker.on("message", (message: WorkbenchLoopStallCatch) => options.report(message));
  worker.on("error", (error: Error) => options.report({ kind: "failed", error: error.message }));
  return {
    stop: async () => {
      clearInterval(heartbeat);
      await worker.terminate();
    },
  };
}
