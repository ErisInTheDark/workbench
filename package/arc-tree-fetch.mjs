// @ts-check
/*
 * Exports:
 * - DaemonTarget: the daemon data root and Git arc identity a request goes through.
 * - daemonTargetOf: the target an environment names, or null outside agent threads.
 * - requestArcHeldFrame: send one Git arc request as the environment's thread and decode its arc-held frame answer.
 * - fetchTreeFiles/fetchTreeFilesSync: paths' bytes in one immutable tree, through the daemon in one request; throw EIO
 *   rather than ever falling back to disk.
 * - fetchHeld/fetchHeldSync: the held-path listing an arc tree loads from, without bytes; throw EIO on failure.
 * Run as a script, it reads `{ mode, request, daemon }` from stdin and writes the daemon's answer to stdout, so the
 * synchronous variants reach the daemon through `spawnSync` without blocking on their own event loop: `tree` mode writes
 * the frame of a tree read, `held` mode the listing JSON.
 * The script uses only the given target, never its own environment: test processes drop agent identity and may move
 * the data root. It lives apart from `requestDaemonGitArc` because that module belongs to the daemon's process kernel,
 * which only a full restart replaces.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ARC_HELD_FRAME_TYPE, decodeArcHeldFrame } from "./arc-held-wire.mjs";
import { ARC_TREE_MANIFEST_ENV, ARC_TREE_PRELOAD_OPTION } from "./arc-tree-manifest.mjs";
import resolveWorkbenchDataRoot from "./workbench-data-root.mjs";
import { daemonGitArcIdentity, readDaemonEndpoint } from "./workbench-daemon.mjs";

/** @typedef {{ dataRoot: string; identity: { threadId: string; harness?: string } }} DaemonTarget */
/** @typedef {{ repoRoot: string; baseline: string; held: Array<{ threadId: string; paths: string[] }> }} HeldRepository */

const SCRIPT = fileURLToPath(import.meta.url);
const MAX_ANSWER_BYTES = 1024 * 1024 * 1024;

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
async function requestDaemon(request, { dataRoot, identity }, { fetch = globalThis.fetch, signal } = {}) {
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
  return response;
}

/** @param {Parameters<typeof requestDaemon>} args */
async function requestFrameBytes(...args) {
  const response = await requestDaemon(...args);
  if (!response.headers.get("content-type")?.startsWith(ARC_HELD_FRAME_TYPE)) throw new Error(`the daemon answered ${args[0].action} without a frame`);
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

/**
 * Runs this module as a script without the arc tree preload, which would otherwise answer its own reads.
 * @param {object} input
 */
function runScript(input) {
  return spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, [ARC_TREE_MANIFEST_ENV]: "", NODE_OPTIONS: (process.env.NODE_OPTIONS ?? "").replace(ARC_TREE_PRELOAD_OPTION, "").trim() },
    input: JSON.stringify(input),
    maxBuffer: MAX_ANSWER_BYTES,
  });
}

/** @param {string} message @param {unknown} cause */
function unreadable(message, cause) {
  return Object.assign(new Error(`EIO: arc tree could not read ${message} (${String(cause ?? "").trim() || "no answer"})`), { code: "EIO" });
}

/** @typedef {{ repoRoot: string; baseline: string; daemon: DaemonTarget }} FetchTree */
/** @typedef {{ cwd: string; holdOwn: boolean; daemon: DaemonTarget }} FetchView */
/** @typedef {{ fetch?: typeof globalThis.fetch; signal?: AbortSignal }} FetchOptions */

/** @param {FetchTree} tree @param {string[]} relatives */
const treeFilesRequest = ({ repoRoot, baseline }, relatives) => ({ action: "arcTreeFiles", cwd: repoRoot, repoRoot, tree: baseline, paths: relatives });
/** @param {FetchView} view */
const heldRequest = ({ cwd, holdOwn }) => ({ action: "arcHeld", cwd, holdOwn });

/**
 * @param {FetchTree} tree @param {string[]} relatives @param {Buffer | null} frame null when it never arrived
 * @param {unknown} cause @returns {Map<string, Buffer | null>}
 */
function treeFilesOf({ repoRoot }, relatives, frame, cause) {
  const files = new Map(frame ? decodeArcHeldFrame(frame).files.map(({ path: relative, contents }) => [String(relative), contents]) : []);
  const unread = relatives.filter(relative => !files.has(relative));
  if (unread.length) {
    const more = unread.length > 1 ? ` and ${unread.length - 1} more` : "";
    throw unreadable(`${path.resolve(repoRoot, unread[0])}${more} at its baseline`, cause);
  }
  return files;
}

/** @param {FetchView} view @param {unknown} body @param {unknown} cause @returns {{ repositories: HeldRepository[] }} */
function heldListingOf({ cwd }, body, cause) {
  const repositories = body && typeof body === "object" ? /** @type {{ repositories?: unknown }} */ (body).repositories : null;
  if (!Array.isArray(repositories)) throw unreadable(`the paths other threads hold under ${cwd}`, cause);
  return { repositories };
}

/** @param {unknown} error */
const messageOf = (error) => error instanceof Error ? error.message : String(error);

/** @param {FetchTree} tree @param {string[]} relatives */
export function fetchTreeFilesSync(tree, relatives) {
  const { status, stdout, stderr } = runScript({ mode: "tree", request: treeFilesRequest(tree, relatives), daemon: tree.daemon });
  return treeFilesOf(tree, relatives, status === 0 ? stdout : null, stderr);
}

/** The asynchronous `fetchTreeFilesSync`. @param {FetchTree} tree @param {string[]} relatives @param {FetchOptions} [options] */
export async function fetchTreeFiles(tree, relatives, options) {
  let frame = null;
  let cause = null;
  try { frame = await requestFrameBytes(treeFilesRequest(tree, relatives), tree.daemon, options); } catch (error) { cause = messageOf(error); }
  return treeFilesOf(tree, relatives, frame, cause);
}

/** @param {FetchView} view */
export function fetchHeldSync(view) {
  const { status, stdout, stderr } = runScript({ mode: "held", request: heldRequest(view), daemon: view.daemon });
  let body = null;
  try { body = status === 0 ? JSON.parse(String(stdout)) : null; } catch { /* reported as unreadable */ }
  return heldListingOf(view, body, stderr);
}

/** The asynchronous `fetchHeldSync`. @param {FetchView} view @param {FetchOptions} [options] */
export async function fetchHeld(view, options) {
  let body = null;
  let cause = null;
  try { body = await (await requestDaemon(heldRequest(view), view.daemon, options)).json(); } catch (error) { cause = messageOf(error); }
  return heldListingOf(view, body, cause);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  const { mode, request, daemon } = JSON.parse(fs.readFileSync(0, "utf8"));
  const answer = mode === "held"
    ? requestDaemon(request, daemon).then(async response => Buffer.from(await response.arrayBuffer()))
    : requestFrameBytes(request, daemon);
  answer.then(
    (bytes) => {
      for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(1, bytes, offset);
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
