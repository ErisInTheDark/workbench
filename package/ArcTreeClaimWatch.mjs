// @ts-check
/*
 * Exports:
 * - ArcTreeClaimWatchState: what a watch needs to resume in another process: the view's cwd and own-work inclusion, the
 *   loading caller's daemon target, each write stamp with the token last seen, and each repository's loaded baseline.
 * - ArcTreeClaimView: the held paths a watch adds to: whether a path key is held, and how to hold another path.
 * - default ArcTreeClaimWatch: notices paths other threads claimed after an arc tree loaded, so their later writes never
 *   show through. The daemon rewrites a worktree's write stamp whenever a write lease on it is granted, and claims precede
 *   the writes they permit; so one small read of each open stamp file after reading a path settles whether anything new
 *   could be claimed, and only a changed stamp relists held paths and fetches new ones at the loaded baseline. Syncs
 *   synchronously for fs methods that must answer at once, or asynchronously, one refresh at a time, for callers that
 *   must not block their event loop.
 */
import fs from "node:fs";
import path from "node:path";
import { fetchHeld, fetchHeldSync, fetchTreeFiles, fetchTreeFilesSync } from "./arc-tree-fetch.mjs";
import { arcTreePathKey } from "./arc-tree-manifest.mjs";

/**
 * @typedef {{
 *   cwd: string;
 *   include: "live" | "proposed" | "sealed";
 *   daemon: import("./arc-tree-fetch.mjs").DaemonTarget;
 *   stamps: Array<{ path: string; seen: string | null }>;
 *   repositories: Array<{ repoRoot: string; baseline: string }>;
 * }} ArcTreeClaimWatchState
 * @typedef {{ has(key: string): boolean; add(target: string, contents: Buffer | null): void }} ArcTreeClaimView
 * @typedef {{ repoRoot: string; baseline: string }} LoadedTree
 */

/** Stamp tokens are 32 hex characters; reading more also notices a longer write. */
const TOKEN_READ_BYTES = 64;

/** @param {number} descriptor @param {Buffer} buffer */
function tokenAt(descriptor, buffer) {
  return buffer.toString("utf8", 0, fs.readSync(descriptor, buffer, 0, TOKEN_READ_BYTES, 0));
}

/** @param {string} file @returns {string | null} */
function readToken(file) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    return tokenAt(descriptor, Buffer.alloc(TOKEN_READ_BYTES));
  } finally {
    fs.closeSync(descriptor);
  }
}

export default class ArcTreeClaimWatch {
  /** @type {ArcTreeClaimWatchState} */
  #state;
  /** @type {Map<string, number>} */
  #descriptors = new Map();
  #buffer = Buffer.alloc(TOKEN_READ_BYTES);
  /** @type {Promise<boolean> | null} */
  #refreshing = null;

  /** @param {ArcTreeClaimWatchState} state */
  constructor(state) {
    this.#state = { ...state, stamps: state.stamps.map(stamp => ({ ...stamp })) };
  }

  /**
   * Each stamp with its current token, for a view about to list held paths: read before the listing, so a write lease
   * granted after it changes them again.
   * @param {readonly string[]} paths
   */
  static readStamps(paths) {
    return [...new Set(paths)].map(file => ({ path: file, seen: readToken(file) }));
  }

  /** @returns {ArcTreeClaimWatchState} */
  get state() {
    return { ...this.#state, stamps: this.#state.stamps.map(stamp => ({ ...stamp })) };
  }

  /**
   * Adds to `view` every path other threads hold now that it lacks, with its bytes at the loaded baseline (null where
   * that lacks it); true when any joined. Relisting or fetching failures throw EIO and leave the stamps unseen, so the
   * next call retries.
   * @param {ArcTreeClaimView} view
   */
  sync(view) {
    const tokens = this.#changedTokens();
    if (!tokens) return false;
    const additions = this.#additions(fetchHeldSync(this.#state), view);
    const fetched = [...additions].map(([tree, targets]) => /** @type {const} */ ([targets, fetchTreeFilesSync({ ...tree, daemon: this.#state.daemon }, [...targets.keys()])]));
    return this.#commit(tokens, view, fetched);
  }

  /**
   * The asynchronous `sync`; concurrent calls share one refresh, then check the stamps again.
   * @param {ArcTreeClaimView} view
   * @param {import("./arc-tree-fetch.mjs").FetchOptions} [options]
   * @returns {Promise<boolean>}
   */
  async syncAsync(view, options) {
    let grew = false;
    while (this.#refreshing) grew = await this.#refreshing || grew;
    const tokens = this.#changedTokens();
    if (!tokens) return grew;
    this.#refreshing = (async () => {
      const additions = this.#additions(await fetchHeld(this.#state, options), view);
      const fetched = await Promise.all([...additions].map(async ([tree, targets]) => /** @type {const} */ ([
        targets, await fetchTreeFiles({ ...tree, daemon: this.#state.daemon }, [...targets.keys()], options),
      ])));
      return this.#commit(tokens, view, fetched);
    })();
    try {
      return await this.#refreshing || grew;
    } finally {
      this.#refreshing = null;
    }
  }

  close() {
    for (const descriptor of this.#descriptors.values()) {
      try { fs.closeSync(descriptor); } catch { /* already closed */ }
    }
    this.#descriptors.clear();
  }

  /** Current tokens when any differs from the last seen, else null. */
  #changedTokens() {
    const tokens = this.#state.stamps.map(stamp => this.#token(stamp.path));
    return tokens.some((token, index) => token !== this.#state.stamps[index].seen) ? tokens : null;
  }

  /**
   * Held paths `view` lacks, by loaded tree, as relative path -> absolute target.
   * @param {{ repositories: import("./arc-tree-fetch.mjs").HeldRepository[] }} listing @param {ArcTreeClaimView} view
   */
  #additions(listing, view) {
    const loaded = new Map(this.#state.repositories.map(tree => [arcTreePathKey(tree.repoRoot), tree]));
    /** @type {Map<LoadedTree, Map<string, string>>} */
    const additions = new Map();
    for (const repository of listing.repositories) {
      const tree = typeof repository?.repoRoot === "string" ? loaded.get(arcTreePathKey(repository.repoRoot)) : undefined;
      if (!tree) continue;
      for (const { paths } of Array.isArray(repository.held) ? repository.held : []) {
        for (const relative of Array.isArray(paths) ? paths : []) {
          if (typeof relative !== "string" || !relative) continue;
          const target = path.resolve(tree.repoRoot, relative);
          if (view.has(arcTreePathKey(target))) continue;
          const targets = additions.get(tree) ?? new Map();
          targets.set(relative, target);
          additions.set(tree, targets);
        }
      }
    }
    return additions;
  }

  /**
   * @param {Array<string | null>} tokens @param {ArcTreeClaimView} view
   * @param {ReadonlyArray<readonly [Map<string, string>, Map<string, Buffer | null>]>} fetched
   */
  #commit(tokens, view, fetched) {
    let grew = false;
    for (const [targets, bytes] of fetched) {
      for (const [relative, target] of targets) {
        view.add(target, bytes.get(relative) ?? null);
        grew = true;
      }
    }
    tokens.forEach((token, index) => { this.#state.stamps[index].seen = token; });
    return grew;
  }

  /** The stamp's current token through a descriptor kept open, so each check is one read; null while it is missing. @param {string} file */
  #token(file) {
    let descriptor = this.#descriptors.get(file);
    if (descriptor === undefined) {
      try {
        descriptor = fs.openSync(file, "r");
      } catch {
        return null;
      }
      this.#descriptors.set(file, descriptor);
    }
    return tokenAt(descriptor, this.#buffer);
  }
}
