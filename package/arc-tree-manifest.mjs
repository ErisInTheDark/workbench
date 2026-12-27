// @ts-check
/*
 * Exports:
 * - ARC_TREE_MANIFEST_ENV: environment variable naming the manifest Node processes preload.
 * - ARC_TREE_PRELOAD_OPTION: the `NODE_OPTIONS` entry that installs ./arc-tree-preload.mjs.
 * - withoutArcTreePreload: an environment that starts Node without the arc tree preload, other options kept.
 * - arcTreePathKey: comparable key for an absolute path on this platform's file system.
 * - writeArcTreeManifest: write (or reuse) a content-addressed arc-held frame for ./arc-tree-preload.mjs and prune stale ones.
 * - readArcTreeManifest: a manifest's shipped bytes (null where the arc tree lacks the path), its disk-verified paths,
 *   each with the daemon target that fetches its baseline, and the claim watch state that picks up later claims.
 * A manifest carries only bytes that differed from disk; held paths whose disk bytes matched the baseline travel as
 * digests, which the preload checks against disk before using it, with the loading caller's daemon target to fetch
 * their baselines once disk stops matching, or to fetch paths other threads claim later.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decodeArcHeldFrame, encodeArcHeldFrame } from "./arc-held-wire.mjs";

export const ARC_TREE_MANIFEST_ENV = "WORKBENCH_ARC_OVERLAY_MANIFEST";
export const ARC_TREE_PRELOAD_OPTION = `--import ${new URL("./arc-tree-preload.mjs", import.meta.url).href}`;

/**
 * `env` without the arc tree preload, keeping every other Node option.
 * @param {NodeJS.ProcessEnv} env @returns {NodeJS.ProcessEnv}
 */
export function withoutArcTreePreload(env) {
  const { [ARC_TREE_MANIFEST_ENV]: _manifest, NODE_OPTIONS: options, ...rest } = env;
  const remaining = (options ?? "").replace(ARC_TREE_PRELOAD_OPTION, "").trim();
  return remaining ? { ...rest, NODE_OPTIONS: remaining } : rest;
}
const MANIFEST_VERSION = 4;
const MANIFEST_SUFFIX = ".wbheld";
/** Published manifests and the temporary files writes leave behind when killed; nothing else in the directory. */
const MANIFEST_FILE = /^[0-9a-f]{64}\.wbheld(?:\.\d+\.[0-9a-f-]{36}\.tmp)?$/u;
/** Manifests nothing has used for this long are pruned; processes already running hold theirs in memory. */
const STALE_MANIFEST_MS = 6 * 60 * 60 * 1000;

/** @param {string} target */
export function arcTreePathKey(target) {
  const resolved = path.resolve(target);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

/**
 * @typedef {{ digest: string; repoRoot: string; baseline: string; relative: string }} VerifiedPath
 * @typedef {Omit<import("./ArcTreeClaimWatch.mjs").ArcTreeClaimWatchState, "daemon">} ManifestWatch
 * @param {string} directory
 * @param {{
 *   files: ReadonlyMap<string, Buffer | null>;
 *   verified: ReadonlyMap<string, VerifiedPath>;
 *   daemon?: import("./arc-tree-fetch.mjs").DaemonTarget | null;
 *   watch?: import("./ArcTreeClaimWatch.mjs").ArcTreeClaimWatchState | null;
 * }} view absolute paths; `daemon` is required when any path is verified, and fetches for the watch too
 * @returns {Promise<string>} the manifest file
 */
export async function writeArcTreeManifest(directory, { files, verified, daemon = null, watch = null }) {
  if (verified.size && !daemon) throw new Error("Disk-verified arc tree paths need a daemon target to fetch their baselines.");
  const fetcher = daemon ?? watch?.daemon ?? null;
  /** @type {Array<{ repoRoot: string; baseline: string }>} */
  const repositories = [];
  const indexes = new Map();
  /** @param {string} repoRoot @param {string} baseline */
  const repositoryIndex = (repoRoot, baseline) => {
    const key = `${repoRoot}\0${baseline}`;
    if (!indexes.has(key)) indexes.set(key, repositories.push({ repoRoot, baseline }) - 1);
    return indexes.get(key);
  };
  const checks = [...verified].map(([target, { digest, repoRoot, baseline, relative }]) => [repositoryIndex(repoRoot, baseline), target, relative, digest]);
  /** @type {ManifestWatch | null} */
  const portableWatch = watch ? { cwd: watch.cwd, include: watch.include, stamps: watch.stamps, repositories: watch.repositories } : null;
  const chunks = encodeArcHeldFrame({
    version: MANIFEST_VERSION,
    verified: checks,
    daemon: verified.size || watch ? fetcher : null,
    watch: portableWatch,
    repositories,
    files: [...files].flatMap(([target, contents]) => verified.has(target) ? [] : [{ repository: -1, path: target, contents }]),
  });
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  await fs.promises.mkdir(directory, { recursive: true });
  const file = path.join(directory, `${hash.digest("hex")}${MANIFEST_SUFFIX}`);
  const now = new Date();
  try {
    await fs.promises.utimes(file, now, now);
  } catch {
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await fs.promises.writeFile(temporary, chunks, { flag: "wx" });
    try {
      await fs.promises.rename(temporary, file);
    } catch (error) {
      // A concurrent run published the same view first.
      await fs.promises.rm(temporary, { force: true });
      if (!fs.existsSync(file)) throw error;
    }
  }
  await pruneManifests(directory, file);
  return file;
}

/** Removes manifests and abandoned writes unused for a while, and the per-run folders older versions left behind. */
async function pruneManifests(/** @type {string} */ directory, /** @type {string} */ current) {
  const cutoff = Date.now() - STALE_MANIFEST_MS;
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    const target = path.join(directory, entry.name);
    // Older versions wrote `manifest-<random>/manifest.json` per run and left them behind when killed.
    if (entry.isDirectory() && /^manifest-/u.test(entry.name) && fs.existsSync(path.join(target, "manifest.json"))) {
      await fs.promises.rm(target, { force: true, recursive: true, maxRetries: 3 }).catch(() => {});
      return;
    }
    if (!entry.isFile() || target === current || !MANIFEST_FILE.test(entry.name)) return;
    const stat = await fs.promises.stat(target).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fs.promises.rm(target, { force: true }).catch(() => {});
  }));
}

/**
 * @typedef {VerifiedPath & { daemon: import("./arc-tree-fetch.mjs").DaemonTarget }} FetchableVerifiedPath
 * @param {string} file
 * @returns {{
 *   held: Map<string, Buffer | null>;
 *   verified: Map<string, FetchableVerifiedPath>;
 *   watch: import("./ArcTreeClaimWatch.mjs").ArcTreeClaimWatchState | null;
 * }}
 */
export function readArcTreeManifest(file) {
  const frame = decodeArcHeldFrame(fs.readFileSync(file));
  const { header } = frame;
  const repositories = Array.isArray(frame.repositories) ? frame.repositories : null;
  const daemon = isDaemonTarget(header.daemon) ? header.daemon : null;
  const watch = header.watch === null ? null : manifestWatch(header.watch);
  if (header.version !== MANIFEST_VERSION || !repositories || !Array.isArray(header.verified) || watch === undefined || (watch && !daemon)) {
    throw new Error(`Arc tree manifest ${file} is invalid.`);
  }
  // Keeps the manifest of a long run that still starts Node children from looking unused.
  const now = new Date();
  try { fs.utimesSync(file, now, now); } catch { /* read-only caches still serve */ }
  const held = new Map(frame.files.map(({ path: target, contents }) => [arcTreePathKey(String(target)), contents]));
  /** @type {Map<string, FetchableVerifiedPath>} */
  const verified = new Map();
  for (const check of header.verified) {
    const [repository, target, relative, digest] = Array.isArray(check) ? check : [];
    const owner = repositories[repository];
    if (!daemon || typeof target !== "string" || typeof relative !== "string" || typeof digest !== "string"
      || !owner || typeof owner.repoRoot !== "string" || typeof owner.baseline !== "string") {
      throw new Error(`Arc tree manifest ${file} is invalid.`);
    }
    verified.set(arcTreePathKey(target), { digest, repoRoot: owner.repoRoot, baseline: owner.baseline, relative, daemon });
  }
  return { held, verified, watch: watch && daemon ? { ...watch, daemon } : null };
}

/**
 * A well-formed manifest watch, or undefined.
 * @param {unknown} value
 * @returns {ManifestWatch | undefined}
 */
function manifestWatch(value) {
  const watch = record(value);
  const stamps = Array.isArray(watch?.stamps) ? watch.stamps.map(record) : null;
  const trees = Array.isArray(watch?.repositories) ? watch.repositories.map(record) : null;
  if (!watch || typeof watch.cwd !== "string" || !["live", "proposed", "sealed"].includes(String(watch.include)) || !stamps || !trees
    || !stamps.every(stamp => typeof stamp?.path === "string" && (stamp.seen === null || typeof stamp.seen === "string"))
    || !trees.every(tree => typeof tree?.repoRoot === "string" && typeof tree.baseline === "string")) return undefined;
  return /** @type {ManifestWatch} */ ({ cwd: watch.cwd, include: watch.include, stamps, repositories: trees });
}

/** @param {unknown} value @returns {Record<string, unknown> | null} */
function record(value) {
  return value && typeof value === "object" ? /** @type {Record<string, unknown>} */ (value) : null;
}

/** A null identity is the base view's target. @param {unknown} value @returns {value is import("./arc-tree-fetch.mjs").DaemonTarget} */
function isDaemonTarget(value) {
  if (!value || typeof value !== "object") return false;
  const { dataRoot, identity } = /** @type {{ dataRoot?: unknown; identity?: { threadId?: unknown; harness?: unknown } | null }} */ (value);
  if (typeof dataRoot !== "string" || !dataRoot) return false;
  return identity === null || (typeof identity?.threadId === "string" && !!identity.threadId
    && (identity.harness === undefined || typeof identity.harness === "string"));
}
