// @ts-check
/*
 * Exports:
 * - DaemonTarget: the daemon data root and Git arc identity a request goes through.
 * - daemonTargetOf: the target an environment names, or null outside agent threads.
 * - requestArcHeldFrame: send one Git arc request as the environment's thread and decode its arc-held frame answer.
 * Run as a script, it reads `{ repoRoot, tree, paths, daemon }` from stdin and writes the daemon's frame of those paths'
 * bytes in that immutable tree to stdout, so the synchronous Node preload can fetch baseline bytes through `spawnSync`.
 * The script uses only the given target, never its own environment: test processes drop agent identity and may move
 * the data root. It lives apart from `requestDaemonGitArc` because that module belongs to the daemon's process kernel,
 * which only a full restart replaces.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ARC_HELD_FRAME_TYPE, decodeArcHeldFrame } from "./arc-held-wire.mjs";
import resolveWorkbenchDataRoot from "./workbench-data-root.mjs";
import { daemonGitArcIdentity, readDaemonEndpoint } from "./workbench-daemon.mjs";

/** @typedef {{ dataRoot: string; identity: { threadId: string; harness?: string } }} DaemonTarget */

/** @param {NodeJS.ProcessEnv} env @returns {DaemonTarget | null} */
export function daemonTargetOf(env) {
  const identity = daemonGitArcIdentity(env);
  return identity ? { dataRoot: resolveWorkbenchDataRoot({ environment: env }), identity } : null;
}

/** @param {Response} response */
async function failureDetail(response) {
  try {
    const { error } = /** @type {{ error?: unknown }} */ (await response.json());
    return typeof error === "string" && error ? `: ${error}` : "";
  } catch {
    return "";
  }
}

/**
 * @param {{ action: string; cwd: string; [field: string]: unknown }} request
 * @param {DaemonTarget} daemon
 * @param {{ fetch?: typeof globalThis.fetch; signal?: AbortSignal }} [options]
 */
async function requestFrameBytes(request, { dataRoot, identity }, { fetch = globalThis.fetch, signal } = {}) {
  // Read per request, so a daemon restart mid-run still answers.
  const endpoint = await readDaemonEndpoint(path.join(dataRoot, "daemon", "runtime.json"));
  if (!endpoint) throw new Error("The Workbench daemon has not published an endpoint.");
  const response = await fetch(new URL("/daemon/git-arc", endpoint.origin), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...request, ...identity }),
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error(`Git arc ${request.action} request failed (HTTP ${response.status}${await failureDetail(response)}).`);
  if (!response.headers.get("content-type")?.startsWith(ARC_HELD_FRAME_TYPE)) throw new Error(`the daemon answered ${request.action} without a frame`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * @param {{ action: string; cwd: string; [field: string]: unknown }} request
 * @param {{ env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch; signal?: AbortSignal }} [options]
 */
export async function requestArcHeldFrame(request, { env = process.env, ...options } = {}) {
  const daemon = daemonTargetOf(env);
  if (!daemon) throw new Error("Git arc requests need a Workbench agent thread identity.");
  return decodeArcHeldFrame(await requestFrameBytes(request, daemon, options));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { repoRoot, tree, paths, daemon } = JSON.parse(fs.readFileSync(0, "utf8"));
  requestFrameBytes({ action: "arcTreeFiles", cwd: repoRoot, repoRoot, tree, paths }, daemon).then(
    (frame) => {
      for (let offset = 0; offset < frame.length;) offset += fs.writeSync(1, frame, offset);
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
