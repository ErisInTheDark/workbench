/*
 * Exports:
 * - default WorkbenchArcTree: the worktree as the calling agent thread builds it (other threads' held paths at the
 *   caller's arc baseline, everything else from disk), or as an explicitly chosen view (a listed thread's, a commit's, or
 *   the base view holding every thread's claims at HEAD) for processes outside agent threads, with in-process reads,
 *   held-path checks, a Node child-process environment and a listing of the threads whose views exist, with parents.
 *   Loads by hashing held files on disk and receiving only the baseline bytes that differ, as an arc-held frame; it
 *   holds the exact disk bytes it hashed for the rest, so a sibling's later edit never shows through. Older daemons
 *   get the whole-contents JSON request. Paths other threads claim after the load join the view at its baseline once a
 *   read notices them, in process and in Node children alike. Falls back to the plain filesystem outside agent threads without a chosen view, or when the daemon view fails. Node children fetch baselines as the loading
 *   caller, whatever identity and data root their own environment carries.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ArcTreeClaimWatch from "./ArcTreeClaimWatch.mjs";
import { daemonTargetOf, heldViewFields, requestArcHeldFrame, requestDaemonJson, viewTargetOf } from "./arc-tree-fetch.mjs";
import { ARC_TREE_MANIFEST_ENV, ARC_TREE_PRELOAD_OPTION, arcTreePathKey, writeArcTreeManifest } from "./arc-tree-manifest.mjs";

const TREE_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const VIEW_INCLUDES = new Set(["live", "proposed", "sealed"]);

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * Keep every well-formed repository and held entry; each malformed one drops only itself. `hasBytes(index, relative)`
 * says whether a held path's bytes are known; paths without them drop, so they read from disk.
 */
function conformRepositories(body, warn, hasBytes = () => true) {
  if (!body || typeof body !== "object" || !Array.isArray(body.repositories)) {
    throw new Error("the daemon's held-paths response lacks repositories");
  }
  let dropped = 0;
  const repositories = body.repositories.flatMap((repository, index) => {
    if (!repository || typeof repository !== "object" || !nonEmptyString(repository.repoRoot) || !TREE_SHA.test(String(repository.baseline))) {
      dropped++;
      return [];
    }
    const held = (Array.isArray(repository.held) ? repository.held : []).flatMap((entry) => {
      // A ref view's paths belong to its commit, not a thread, so their owner is null.
      if (!entry || typeof entry !== "object" || !(entry.threadId === null || nonEmptyString(entry.threadId)) || !Array.isArray(entry.paths)) {
        dropped++;
        return [];
      }
      const paths = entry.paths.filter((relative) => nonEmptyString(relative) && hasBytes(index, relative));
      dropped += entry.paths.length - paths.length;
      return [{ threadId: entry.threadId, paths }];
    });
    const head = typeof repository.head === "string" && TREE_SHA.test(repository.head) ? repository.head : null;
    return [{ index, root: path.resolve(repository.repoRoot), head, baseline: repository.baseline, held }];
  });
  if (dropped) warn(`Workbench arc tree dropped ${dropped} malformed daemon entr${dropped === 1 ? "y" : "ies"}; their paths read from disk.`);
  return repositories;
}

const DISK_READ_BATCH = 64;

async function readDisk(target) {
  try {
    return await fs.promises.readFile(target);
  } catch {
    return null;
  }
}

function digest(bytes) {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

/** Each target's disk bytes, null where unreadable, a batch at a time. */
async function readDiskFiles(targets, signal) {
  const bytes = new Map();
  for (let offset = 0; offset < targets.length; offset += DISK_READ_BATCH) {
    signal?.throwIfAborted();
    await Promise.all(targets.slice(offset, offset + DISK_READ_BATCH).map(async (target) => { bytes.set(target, await readDisk(target)); }));
  }
  return bytes;
}

/** The whole-contents JSON request older daemons answer: every held path's baseline bytes as base64. */
async function loadWholeContents({ root, include, ref, daemon, fetch, signal, warn }) {
  const body = await requestDaemonJson({ action: "arcHeld", contents: true, cwd: root, ...heldViewFields(daemon, include, ref) }, daemon, { fetch, signal });
  const contentsOf = (index) => {
    const contents = body?.repositories?.[index]?.contents;
    return contents && typeof contents === "object" ? contents : {};
  };
  const repositories = conformRepositories(body, warn, (index, relative) => {
    const contents = contentsOf(index);
    return Object.hasOwn(contents, relative) && (contents[relative] === null || typeof contents[relative] === "string");
  });
  const files = new Map();
  for (const { index, root: repoRoot, held } of repositories) {
    for (const { paths } of held) {
      for (const relative of paths) {
        const content = contentsOf(index)[relative];
        files.set(path.resolve(repoRoot, relative), content === null ? null : Buffer.from(content, "base64"));
      }
    }
  }
  return { files, verified: new Map(), repositories, stamps: null };
}

/**
 * Lists held paths, hashes their disk bytes, then receives baseline bytes only where those differ (or where the held
 * set grew in between); every other held path keeps the exact disk bytes that were hashed. The listing names the
 * daemon's write stamps, read before the frame request lists again, so claims that listing misses change them.
 */
async function loadDigested({ root, include, ref, daemon, fetch, signal, warn }) {
  const viewFields = heldViewFields(daemon, include, ref);
  const listed = await requestDaemonJson({ action: "arcHeld", cwd: root, ...viewFields }, daemon, { fetch, signal });
  const listing = conformRepositories(listed, () => {});
  const stamps = Array.isArray(listed.writeStamps) ? ArcTreeClaimWatch.readStamps(listed.writeStamps.filter(nonEmptyString)) : null;
  const disk = await readDiskFiles([...new Set(listing.flatMap(({ root: repoRoot, held }) => held.flatMap(({ paths }) => (
    paths.map(relative => path.resolve(repoRoot, relative))
  ))))], signal);
  const diskDigests = Object.fromEntries(listing.map(({ root: repoRoot, held }) => [repoRoot, Object.fromEntries(held.flatMap(({ paths }) => (
    paths.map(relative => [relative, digest(disk.get(path.resolve(repoRoot, relative)) ?? null)])
  )))]));
  const frame = await requestArcHeldFrame({ action: "arcHeld", cwd: root, diskDigests, ...viewFields }, daemon, { fetch, signal });
  const shipped = new Map(frame.files.flatMap(({ repository, path: relative, contents }) => (
    Number.isInteger(repository) && nonEmptyString(relative) ? [[`${repository}\0${relative}`, contents]] : []
  )));
  const repositories = conformRepositories({ repositories: frame.repositories }, warn, (index, relative) => (
    shipped.has(`${index}\0${relative}`) || disk.has(path.resolve(String(frame.repositories[index].repoRoot), relative))
  ));
  const files = new Map();
  const verified = new Map();
  for (const { index, root: repoRoot, baseline, held } of repositories) {
    for (const { paths } of held) {
      for (const relative of paths) {
        const target = path.resolve(repoRoot, relative);
        const key = `${index}\0${relative}`;
        if (!shipped.has(key)) {
          const bytes = disk.get(target) ?? null;
          files.set(target, bytes);
          if (bytes) verified.set(target, { digest: digest(bytes), repoRoot, baseline, relative });
          continue;
        }
        files.set(target, shipped.get(key));
      }
    }
  }
  return { files, verified, repositories, stamps };
}

function missing(target) {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${target}'`), {
    code: "ENOENT", errno: -os.constants.errno.ENOENT, path: target, syscall: "open",
  });
}

export default class WorkbenchArcTree {
  #held;
  #manifest = null;
  /** Held paths whose disk bytes matched the baseline when hashed: their digest, repository and baseline tree. */
  #verified;
  /** The loading caller's daemon data root and identity, which fetch verified paths' baselines. */
  #daemon;
  /** Notices paths other threads claim after the load; null without daemon write stamps. */
  #watch;
  /** The load's fetch, which also asks for later claims. */
  #fetch;
  /** @type {import("./ArcTreeClaimWatch.mjs").ArcTreeClaimView} */
  #claimView = {
    has: key => this.#held.has(key),
    add: (target, content) => {
      this.files.set(target, content);
      this.#held.set(arcTreePathKey(target), content);
      this.#manifest = null;
    },
  };

  constructor(source, cwd, files, repositories, verified = new Map(), daemon = null, watch = null, fetch = undefined) {
    this.source = source;
    this.cwd = cwd;
    this.files = files;
    this.repositories = repositories;
    this.#verified = verified;
    this.#daemon = daemon;
    this.#watch = watch;
    this.#fetch = fetch;
    this.#held = new Map([...files].map(([target, content]) => [arcTreePathKey(target), content]));
  }

  static async load({ cwd = process.cwd(), view: chosen, include = "live", env = process.env, fetch, signal, warn = () => {} } = {}) {
    const root = path.resolve(cwd);
    signal?.throwIfAborted();
    if (!VIEW_INCLUDES.has(include)) throw new Error(`include must be one of ${[...VIEW_INCLUDES].join(", ")}; got ${JSON.stringify(include)}.`);
    const ref = typeof chosen === "object" && "ref" in chosen ? chosen.ref : undefined;
    if (chosen === "base" && include !== "live") throw new Error("include needs a thread's view; the base view holds every thread already.");
    if (ref !== undefined && include !== "live") throw new Error("include needs a thread's view; a ref view holds no thread's claims.");
    const daemon = chosen ? viewTargetOf(chosen, env) : daemonTargetOf(env);
    if (!daemon) return new WorkbenchArcTree("filesystem", root, new Map(), []);
    const request = { root, include, ref, daemon, fetch, signal, warn };
    let view;
    try {
      // A daemon predating digests rejects them; it still answers the whole-contents request. Chosen views postdate both.
      view = await loadDigested(request).catch(async (error) => {
        signal?.throwIfAborted();
        if (chosen) throw error;
        return await loadWholeContents(request).catch(() => { throw error; });
      });
      if (!view.repositories.length) throw new Error(`no Workbench arc covers ${root}`);
    } catch (error) {
      signal?.throwIfAborted();
      warn(`Workbench arc tree unavailable (${error instanceof Error ? error.message : String(error)}); reading the filesystem, including other threads' live edits.`);
      return new WorkbenchArcTree("filesystem", root, new Map(), []);
    }
    const { files, verified, stamps } = view;
    const repositories = view.repositories.map(({ root: repoRoot, head, baseline, held }) => ({ root: repoRoot, head, baseline, held }));
    const watch = stamps?.length ? new ArcTreeClaimWatch({
      cwd: root, include, daemon, stamps, repositories: repositories.map(({ root: repoRoot, baseline }) => ({ repoRoot, baseline })),
    }) : null;
    return new WorkbenchArcTree("arc", root, files, repositories, verified, daemon, watch, fetch);
  }

  static async views({ cwd = process.cwd(), env = process.env, fetch, signal } = {}) {
    const body = await requestDaemonJson({ action: "arcViews", cwd: path.resolve(cwd) }, viewTargetOf("base", env), { fetch, signal });
    if (!body || typeof body !== "object" || !Array.isArray(body.views)) throw new Error("the daemon's arc views response lacks views");
    const text = (value) => nonEmptyString(value) ? value : null;
    return body.views.flatMap((entry) => entry && typeof entry === "object" && nonEmptyString(entry.threadId) && Number.isInteger(entry.heldPaths)
      ? [{ threadId: entry.threadId, title: text(entry.title), intent: text(entry.intent), heldPaths: entry.heldPaths, parentThreadId: text(entry.parentThreadId) }]
      : []);
  }

  static fromFiles(cwd, files, repositories = []) {
    const root = path.resolve(cwd);
    return new WorkbenchArcTree("arc", root, new Map([...files].map(([relative, content]) => [path.resolve(root, relative), content])), repositories);
  }

  get isEmpty() {
    return !this.files.size;
  }

  async readFile(target, encoding) {
    const resolved = path.resolve(this.cwd, target);
    const key = arcTreePathKey(resolved);
    let content = this.#held.get(key);
    if (content === undefined) {
      let disk;
      try {
        disk = { bytes: await fs.promises.readFile(resolved, encoding ? { encoding } : undefined) };
      } catch (error) {
        disk = { error };
      }
      // Asked after the read: a claim precedes the writes it permits, so any write the read saw already changed a stamp.
      await this.#watch?.syncAsync(this.#claimView, { fetch: this.#fetch });
      content = this.#held.get(key);
      if (content === undefined) {
        if ("error" in disk) throw disk.error;
        return disk.bytes;
      }
    }
    if (content === null) throw missing(resolved);
    return encoding ? content.toString(encoding) : Buffer.from(content);
  }

  exists(target) {
    const resolved = path.resolve(this.cwd, target);
    const key = arcTreePathKey(resolved);
    if (!this.#held.has(key)) {
      const onDisk = fs.existsSync(resolved);
      this.syncClaims();
      if (!this.#held.has(key)) return onDisk;
    }
    return this.#held.get(key) !== null;
  }

  holds(target) {
    this.syncClaims();
    return this.#held.has(arcTreePathKey(path.resolve(this.cwd, target)));
  }

  /** Takes in paths other threads claimed since the last check, at the loaded baseline; true when any joined. */
  syncClaims() {
    return this.#watch?.sync(this.#claimView) ?? false;
  }

  async nodeEnvironment({ env = process.env, directory } = {}) {
    if (this.isEmpty && !this.#watch) return {};
    const parent = path.resolve(this.cwd, directory ?? path.join("node_modules", ".cache", "wb-arc-tree"));
    this.#manifest ??= writeArcTreeManifest(parent, {
      files: this.files, verified: this.#verified, daemon: this.#daemon, watch: this.#watch?.state ?? null,
    });
    let file;
    try {
      file = await this.#manifest;
    } catch (error) {
      this.#manifest = null;
      throw error;
    }
    return {
      [ARC_TREE_MANIFEST_ENV]: file,
      NODE_OPTIONS: env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${ARC_TREE_PRELOAD_OPTION}` : ARC_TREE_PRELOAD_OPTION,
    };
  }

  /** Manifests are content-addressed and shared by runs holding the same view; pruning, not disposal, retires them. */
  async dispose() {
    this.#manifest = null;
    this.#watch?.close();
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}
