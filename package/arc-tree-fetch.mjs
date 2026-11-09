// @ts-check
/*
 * Exports:
 * - requestArcHeldFrame: send one Git arc request as the invoking thread and decode its arc-held frame answer.
 * Run as a script, it reads `{ repoRoot, tree, paths }` from stdin and writes the daemon's frame of those paths' bytes in
 * that immutable tree to stdout, so the synchronous Node preload can fetch baseline bytes through `spawnSync`.
 * It lives apart from `requestDaemonGitArc` because that module belongs to the daemon's process kernel, which only a
 * full restart replaces.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ARC_HELD_FRAME_TYPE, decodeArcHeldFrame } from "./arc-held-wire.mjs";
import resolveWorkbenchDataRoot from "./workbench-data-root.mjs";
import { daemonGitArcIdentity, readDaemonEndpoint } from "./workbench-daemon.mjs";

/**
 * @param {{ action: string; cwd: string; [field: string]: unknown }} request
 * @param {{ env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch; signal?: AbortSignal }} [options]
 */
async function requestFrameBytes(request, { env = process.env, fetch = globalThis.fetch, signal } = {}) {
  const endpoint = await readDaemonEndpoint(path.join(resolveWorkbenchDataRoot({ environment: env }), "daemon", "runtime.json"));
  if (!endpoint) throw new Error("The Workbench daemon has not published an endpoint.");
  const response = await fetch(new URL("/daemon/git-arc", endpoint.origin), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...request, ...daemonGitArcIdentity(env) }),
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error(`Git arc ${request.action} request failed (HTTP ${response.status}).`);
  if (!response.headers.get("content-type")?.startsWith(ARC_HELD_FRAME_TYPE)) throw new Error(`the daemon answered ${request.action} without a frame`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * @param {{ action: string; cwd: string; [field: string]: unknown }} request
 * @param {{ env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch; signal?: AbortSignal }} [options]
 */
export async function requestArcHeldFrame(request, options) {
  return decodeArcHeldFrame(await requestFrameBytes(request, options));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { repoRoot, tree, paths } = JSON.parse(fs.readFileSync(0, "utf8"));
  requestFrameBytes({ action: "arcTreeFiles", cwd: repoRoot, repoRoot, tree, paths }).then(
    (frame) => {
      for (let offset = 0; offset < frame.length;) offset += fs.writeSync(1, frame, offset);
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
