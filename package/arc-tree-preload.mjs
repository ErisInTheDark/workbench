// @ts-check
/*
 * No exports. Node `--import` preload, plain JavaScript so it loads before any TypeScript loader exists: answer reads of
 * other threads' held paths from the arc tree manifest, and make paths the caller's arc tree lacks look absent.
 * Held paths whose disk bytes matched the baseline are read from disk and used only when they still hash to it. The
 * first one a sibling has since edited settles every such path of its baseline tree: those still matching keep their
 * disk bytes, and one daemon request, as the manifest's loading caller, fetches the baselines of all the rest, so a live
 * edit never shows through and a busy sibling costs one fetch rather than one per file.
 * Paths no thread held at load read from disk, then ask the manifest's claim watch whether another thread has claimed
 * any since; those it has answer from the loaded baseline instead, so their later writes never show through either.
 * Node's module resolver stats files internally, so it still finds hidden files; reading them then fails as missing.
 * Held files another thread deleted on disk still resolve and load as modules, so the caller's baseline stays whole.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import module, { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ArcTreeClaimWatch from "./ArcTreeClaimWatch.mjs";
import { fetchTreeFilesSync } from "./arc-tree-fetch.mjs";
import { ARC_TREE_MANIFEST_ENV, arcTreePathKey, readArcTreeManifest } from "./arc-tree-manifest.mjs";

/** @typedef {(error: NodeJS.ErrnoException | null, value?: unknown) => void} Callback */
/** @typedef {(...values: unknown[]) => unknown} LooseFunction */
/** @typedef {ReturnType<typeof readArcTreeManifest>} Overlay */

/** What Node and TypeScript loaders try after an extensionless or `.js` specifier. */
const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];

/** @param {Overlay} overlay */
function install({ held: shipped, verified, watch: watchState }) {
  const watch = watchState ? new ArcTreeClaimWatch(watchState) : null;
  /** @param {unknown} target */
  const keyOf = (target) => {
    if (typeof target === "string") return arcTreePathKey(target);
    if (target instanceof URL) return target.protocol === "file:" ? arcTreePathKey(fileURLToPath(target)) : null;
    if (Buffer.isBuffer(target)) return arcTreePathKey(target.toString());
    return null;
  };
  /**
   * Whether the arc tree has the path: undefined when no other thread holds it, null where the arc tree lacks it.
   * @param {unknown} target
   */
  const presence = (target) => {
    const key = keyOf(target);
    if (key === null) return undefined;
    if (shipped.has(key)) return shipped.get(key) === null ? null : true;
    return verified.has(key) ? true : undefined;
  };
  /**
   * @param {unknown} target
   * @returns {Buffer | null | undefined} undefined when no other thread holds the path
   */
  const held = (target) => {
    const key = keyOf(target);
    if (key === null) return undefined;
    if (!shipped.has(key)) {
      const check = verified.get(key);
      if (!check) return undefined;
      if (!shipDisk(key, check)) settleTree(check);
    }
    return shipped.get(key);
  };
  /**
   * Ships a verified path's disk bytes while they still hash to its baseline digest; false once a sibling changed them.
   * @param {string} key @param {import("./arc-tree-manifest.mjs").FetchableVerifiedPath} check
   */
  const shipDisk = (key, { repoRoot, relative, digest }) => {
    let disk;
    try { disk = /** @type {Buffer} */ (original.readFileSync.call(fs, path.resolve(repoRoot, relative))); } catch { return false; }
    if (createHash("sha256").update(disk).digest("hex") !== digest) return false;
    shipped.set(key, disk);
    verified.delete(key);
    return true;
  };
  /**
   * Settles every verified path of one baseline tree, fetching all those siblings changed in one request.
   * @param {import("./arc-tree-manifest.mjs").FetchableVerifiedPath} tree
   */
  const settleTree = (tree) => {
    const diverged = [...verified].filter(([key, check]) => check.repoRoot === tree.repoRoot && check.baseline === tree.baseline && !shipDisk(key, check));
    const baselines = fetchTreeFilesSync(tree, diverged.map(([, { relative }]) => relative));
    for (const [key, { relative }] of diverged) {
      shipped.set(key, baselines.get(relative) ?? null);
      verified.delete(key);
    }
  };
  /** @type {import("./ArcTreeClaimWatch.mjs").ArcTreeClaimView} */
  const claimView = {
    has: key => shipped.has(key) || verified.has(key),
    add: (target, contents) => { shipped.set(arcTreePathKey(target), contents); },
  };
  /** Takes in every path other threads claimed since the last check, at the loaded baseline. */
  const syncClaims = () => { watch?.sync(claimView); };
  /**
   * Whether another thread claimed an unheld path since the last check. Asked after the disk operation: a claim precedes
   * the writes it permits, so any write that operation saw has already changed a stamp.
   * @param {unknown} target
   */
  const claimedSince = (target) => {
    if (!watch || keyOf(target) === null) return false;
    syncClaims();
    return presence(target) !== undefined;
  };
  /**
   * Runs a synchronous disk operation on a path no other thread held, then answers from the arc tree instead when one
   * has claimed it since.
   * @template T @param {unknown} target @param {() => T} disk @param {() => T} tree @returns {T}
   */
  const fromDisk = (target, disk, tree) => {
    /** @type {{ value: T } | { error: unknown }} */
    let outcome;
    try { outcome = { value: disk() }; } catch (error) { outcome = { error }; }
    if (claimedSince(target)) return tree();
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  };
  /**
   * The asynchronous `fromDisk`.
   * @template T @param {unknown} target @param {() => Promise<T>} disk @param {() => Promise<T>} tree @returns {Promise<T>}
   */
  const fromDiskAsync = async (target, disk, tree) => {
    /** @type {{ value: T } | { error: unknown }} */
    let outcome;
    try { outcome = { value: await disk() }; } catch (error) { outcome = { error }; }
    if (claimedSince(target)) return await tree();
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  };
  /**
   * The callback `fromDisk`: `disk` receives the callback the original method answers.
   * @param {unknown} target @param {Callback} callback @param {(callback: Callback) => void} disk @param {(callback: Callback) => void} tree
   */
  const fromDiskCallback = (target, callback, disk, tree) => {
    disk((error, value) => {
      let claimed;
      try { claimed = claimedSince(target); } catch (failure) { return callback(/** @type {NodeJS.ErrnoException} */ (failure)); }
      if (claimed) tree(callback);
      else callback(error, value);
    });
  };
  /** @param {string} syscall @param {unknown} target */
  const missing = (syscall, target) => Object.assign(
    new Error(`ENOENT: no such file or directory, ${syscall} '${String(target)}'`),
    { code: "ENOENT", errno: -os.constants.errno.ENOENT, path: String(target), syscall },
  );
  /** @param {Buffer} content @param {unknown} options */
  const encoded = (content, options) => {
    const encoding = typeof options === "string"
      ? /** @type {BufferEncoding} */ (options)
      : /** @type {{ encoding?: BufferEncoding | null } | undefined} */ (options)?.encoding;
    return encoding ? content.toString(encoding) : Buffer.from(content);
  };
  /** @param {unknown} directory @param {unknown[]} entries */
  const visible = (directory, entries) => {
    syncClaims();
    return entries.filter((entry) => {
      const dirent = entry instanceof fs.Dirent ? entry : null;
      const name = dirent ? dirent.name : entry;
      if (typeof name !== "string") return true;
      const parent = dirent ? dirent.parentPath : directory instanceof URL ? fileURLToPath(directory) : String(directory);
      return presence(path.join(parent, name)) !== null;
    });
  };
  /** @param {unknown[]} args */
  const callbackOf = (args) => /** @type {Callback} */ (args.at(-1));
  /** @param {Callback} callback @param {NodeJS.ErrnoException | null} error @param {unknown} [value] */
  const later = (callback, error, value) => process.nextTick(() => callback(error, value));

  const { promises } = fs;
  const original = {
    access: /** @type {LooseFunction} */ (fs.access),
    accessSync: fs.accessSync,
    existsSync: fs.existsSync,
    lstat: /** @type {LooseFunction} */ (fs.lstat),
    lstatSync: /** @type {LooseFunction} */ (fs.lstatSync),
    promisesAccess: promises.access,
    promisesLstat: /** @type {LooseFunction} */ (promises.lstat),
    promisesReadFile: /** @type {LooseFunction} */ (promises.readFile),
    promisesReaddir: /** @type {LooseFunction} */ (promises.readdir),
    promisesStat: /** @type {LooseFunction} */ (promises.stat),
    readFile: /** @type {LooseFunction} */ (fs.readFile),
    readFileSync: /** @type {LooseFunction} */ (fs.readFileSync),
    readdir: /** @type {LooseFunction} */ (fs.readdir),
    readdirSync: /** @type {LooseFunction} */ (fs.readdirSync),
    realpath: /** @type {LooseFunction} */ (fs.realpath),
    stat: /** @type {LooseFunction} */ (fs.stat),
    statSync: /** @type {LooseFunction} */ (fs.statSync),
  };
  /** @param {string} syscall @param {LooseFunction} sync */
  const statSync = (syscall, sync) => {
    /** @param {unknown} target @param {fs.StatSyncOptions | undefined} options @returns {unknown} */
    const patched = (target, options) => {
      const present = presence(target);
      if (present === true) return sync.call(fs, target, options);
      if (present === undefined) return fromDisk(target, () => sync.call(fs, target, options), () => patched(target, options));
      if (options?.throwIfNoEntry === false) return undefined;
      throw missing(syscall, target);
    };
    return patched;
  };
  /** @param {string} syscall @param {LooseFunction} callbackStat */
  const statCallback = (syscall, callbackStat) => {
    const patched = (/** @type {unknown} */ target, /** @type {unknown[]} */ ...args) => {
      const present = presence(target);
      if (present === true) return callbackStat.call(fs, target, ...args);
      if (present === null) return later(callbackOf(args), missing(syscall, target));
      fromDiskCallback(target, callbackOf(args),
        callback => callbackStat.call(fs, target, ...args.slice(0, -1), callback),
        callback => patched(target, ...args.slice(0, -1), callback));
    };
    return patched;
  };
  /** @param {string} syscall @param {LooseFunction} promiseStat */
  const statPromise = (syscall, promiseStat) => {
    /** @param {unknown} target @param {unknown} options @returns {Promise<unknown>} */
    const patched = async (target, options) => {
      const present = presence(target);
      if (present === null) throw missing(syscall, target);
      if (present === true) return await promiseStat.call(promises, target, options);
      return await fromDiskAsync(target, async () => await promiseStat.call(promises, target, options), async () => await patched(target, options));
    };
    return patched;
  };

  /**
   * A held file the arc tree has but disk lacks: another thread deleted it, and the caller's baseline still needs it.
   * @param {unknown} target
   */
  const heldOnlyHere = (target) => presence(target) === true && !original.existsSync(/** @type {fs.PathLike} */ (target));
  /** @param {LooseFunction} realpath */
  const realpathOf = (realpath) => (/** @type {unknown} */ target, /** @type {unknown[]} */ ...args) => (
    heldOnlyHere(target) ? path.resolve(String(target instanceof URL ? fileURLToPath(target) : target)) : realpath(target, ...args)
  );
  const realpathSync = Object.assign(realpathOf(/** @type {LooseFunction} */ (fs.realpathSync)), {
    native: realpathOf(/** @type {LooseFunction} */ (fs.realpathSync.native)),
  });
  /**
   * The held-only file a module specifier names, trying the extensions and index files Node and TypeScript loaders would.
   * @param {string} specifier @param {string | undefined} parentURL
   */
  const heldModule = (specifier, parentURL) => {
    if (!specifier.startsWith(".") && !specifier.startsWith("file:") && !path.isAbsolute(specifier)) return null;
    const parent = parentURL?.startsWith("file:") ? path.dirname(fileURLToPath(parentURL)) : process.cwd();
    const base = specifier.startsWith("file:") ? fileURLToPath(specifier) : path.resolve(parent, specifier);
    const stem = base.replace(/\.(?:c|m)?js$/u, "");
    const candidates = [base, ...MODULE_EXTENSIONS.map(extension => `${stem}${extension}`), ...MODULE_EXTENSIONS.map(extension => path.join(base, `index${extension}`))];
    const found = candidates.find(heldOnlyHere);
    return found ? pathToFileURL(found).href : null;
  };

  Object.assign(fs, {
    realpathSync,
    /** @param {unknown} target @param {unknown[]} args */
    realpath(target, ...args) {
      if (!heldOnlyHere(target)) return original.realpath.call(fs, target, ...args);
      later(callbackOf(args), null, path.resolve(String(target instanceof URL ? fileURLToPath(target) : target)));
    },
    /** @param {unknown} target @param {unknown} [options] */
    readFileSync(target, options) {
      const content = held(target);
      if (content === undefined) return fromDisk(target, () => original.readFileSync.call(fs, target, options), () => fs.readFileSync(/** @type {fs.PathOrFileDescriptor} */ (target), /** @type {undefined} */ (options)));
      if (content === null) throw missing("open", target);
      return encoded(content, options);
    },
    /** @param {unknown} target @param {unknown[]} args */
    readFile(target, ...args) {
      let content;
      try {
        content = held(target);
      } catch (error) {
        later(callbackOf(args), /** @type {NodeJS.ErrnoException} */ (error));
        return;
      }
      if (content === undefined) {
        fromDiskCallback(target, callbackOf(args),
          callback => original.readFile.call(fs, target, ...args.slice(0, -1), callback),
          callback => /** @type {LooseFunction} */ (fs.readFile)(target, ...args.slice(0, -1), callback));
      } else if (content === null) later(callbackOf(args), missing("open", target));
      else later(callbackOf(args), null, encoded(content, args.length > 1 ? args[0] : undefined));
    },
    /** @param {fs.PathLike} target */
    existsSync(target) {
      const present = presence(target);
      if (present === undefined) return fromDisk(target, () => original.existsSync(target), () => fs.existsSync(target));
      return present === true;
    },
    /** @param {fs.PathLike} target @param {number} [mode] */
    accessSync(target, mode) {
      const present = presence(target);
      if (present === null) throw missing("access", target);
      if (present === true) return original.accessSync(target, mode);
      fromDisk(target, () => original.accessSync(target, mode), () => fs.accessSync(target, mode));
    },
    access: statCallback("access", original.access),
    statSync: statSync("stat", original.statSync),
    lstatSync: statSync("lstat", original.lstatSync),
    stat: statCallback("stat", original.stat),
    lstat: statCallback("lstat", original.lstat),
    /** @param {unknown} directory @param {unknown} [options] */
    readdirSync(directory, options) {
      return visible(directory, /** @type {unknown[]} */ (original.readdirSync.call(fs, directory, options)));
    },
    /** @param {unknown} directory @param {unknown[]} args */
    readdir(directory, ...args) {
      const callback = callbackOf(args);
      original.readdir.call(fs, directory, ...args.slice(0, -1), /** @type {Callback} */ ((error, entries) => {
        if (error) return callback(error);
        let listed;
        try { listed = visible(directory, /** @type {unknown[]} */ (entries ?? [])); } catch (failure) { return callback(/** @type {NodeJS.ErrnoException} */ (failure)); }
        callback(null, listed);
      }));
    },
  });
  Object.assign(promises, {
    /** @param {unknown} target @param {unknown} [options] */
    async readFile(target, options) {
      const content = held(target);
      if (content === undefined) {
        return await fromDiskAsync(target, async () => await original.promisesReadFile.call(promises, target, options),
          async () => await /** @type {LooseFunction} */ (promises.readFile)(target, options));
      }
      if (content === null) throw missing("open", target);
      return encoded(content, options);
    },
    /** @param {fs.PathLike} target @param {number} [mode] */
    async access(target, mode) {
      const present = presence(target);
      if (present === null) throw missing("access", target);
      if (present === true) return await original.promisesAccess(target, mode);
      await fromDiskAsync(target, async () => await original.promisesAccess(target, mode), async () => await promises.access(target, mode));
    },
    stat: statPromise("stat", original.promisesStat),
    lstat: statPromise("lstat", original.promisesLstat),
    /** @param {unknown} directory @param {unknown} [options] */
    async readdir(directory, options) {
      return visible(directory, /** @type {unknown[]} */ (await original.promisesReaddir.call(promises, directory, options)));
    },
  });
  syncBuiltinESMExports();
  // Module resolution stats files where no fs patch reaches; a held-only file resolves here once Node finds nothing.
  module.registerHooks?.({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const url = heldModule(specifier, context.parentURL);
        if (!url) throw error;
        return { url, shortCircuit: true };
      }
    },
    load(url, context, nextLoad) {
      try {
        return nextLoad(url, context);
      } catch (error) {
        const content = url.startsWith("file:") && heldOnlyHere(fileURLToPath(url)) ? held(fileURLToPath(url)) : null;
        if (!content) throw error;
        return { format: context.format ?? "commonjs", source: content, shortCircuit: true };
      }
    },
  });
}

const manifest = process.env[ARC_TREE_MANIFEST_ENV];
if (manifest) install(readArcTreeManifest(manifest));
