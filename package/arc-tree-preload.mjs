// @ts-check
/*
 * No exports. Node `--import` preload, plain JavaScript so it loads before any TypeScript loader exists: answer reads of
 * other threads' held paths from the arc tree manifest, and make paths the caller's arc tree lacks look absent.
 * Held paths whose disk bytes matched the baseline are read from disk and used only when they still hash to it; a
 * sibling's later or partial edit instead fetches the baseline bytes from the daemon, as the manifest's loading caller,
 * so a live edit never shows through.
 * Node's module resolver stats files internally, so it still finds hidden files; reading them then fails as missing.
 * Held files another thread deleted on disk still resolve and load as modules, so the caller's baseline stays whole.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import module, { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeArcHeldFrame } from "./arc-held-wire.mjs";
import { ARC_TREE_MANIFEST_ENV, arcTreePathKey, readArcTreeManifest } from "./arc-tree-manifest.mjs";

/** @typedef {(error: NodeJS.ErrnoException | null, value?: unknown) => void} Callback */
/** @typedef {(...values: unknown[]) => unknown} LooseFunction */
/** @typedef {ReturnType<typeof readArcTreeManifest>} Overlay */

const PRELOAD_OPTION = `--import ${import.meta.url}`;
const FETCH_SCRIPT = fileURLToPath(new URL("./arc-tree-fetch.mjs", import.meta.url));
/** What Node and TypeScript loaders try after an extensionless or `.js` specifier. */
const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];

/**
 * One held path's bytes in its immutable baseline tree, through the daemon; throws rather than ever falling back to disk.
 * @param {string} target
 * @param {import("./arc-tree-manifest.mjs").FetchableVerifiedPath} check
 */
function fetchBaseline(target, { repoRoot, baseline, relative, daemon }) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [FETCH_SCRIPT], {
    env: { ...process.env, [ARC_TREE_MANIFEST_ENV]: "", NODE_OPTIONS: (process.env.NODE_OPTIONS ?? "").replace(PRELOAD_OPTION, "").trim() },
    input: JSON.stringify({ repoRoot, tree: baseline, paths: [relative], daemon }),
    maxBuffer: 1024 * 1024 * 1024,
  });
  const file = status === 0 ? decodeArcHeldFrame(stdout).files[0] : null;
  if (!file) {
    throw Object.assign(new Error(`EIO: arc tree could not read ${target} at its baseline (${String(stderr ?? "").trim() || "no answer"})`), { code: "EIO" });
  }
  return file.contents;
}

/** @param {Overlay} overlay */
function install({ held: shipped, verified }) {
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
    if (shipped.has(key)) return shipped.get(key);
    const check = verified.get(key);
    if (!check) return undefined;
    const file = target instanceof URL ? fileURLToPath(target) : String(target);
    let disk = null;
    try { disk = /** @type {Buffer} */ (original.readFileSync.call(fs, file)); } catch { /* absent now: fetch the baseline */ }
    const content = disk && createHash("sha256").update(disk).digest("hex") === check.digest ? disk : fetchBaseline(file, check);
    shipped.set(key, content);
    verified.delete(key);
    return content;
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
  const visible = (directory, entries) => entries.filter((entry) => {
    const dirent = entry instanceof fs.Dirent ? entry : null;
    const name = dirent ? dirent.name : entry;
    if (typeof name !== "string") return true;
    const parent = dirent ? dirent.parentPath : directory instanceof URL ? fileURLToPath(directory) : String(directory);
    return presence(path.join(parent, name)) !== null;
  });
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
  const statSync = (syscall, sync) => (/** @type {unknown} */ target, /** @type {fs.StatSyncOptions | undefined} */ options) => {
    if (presence(target) !== null) return sync.call(fs, target, options);
    if (options?.throwIfNoEntry === false) return undefined;
    throw missing(syscall, target);
  };
  /** @param {string} syscall @param {LooseFunction} callbackStat */
  const statCallback = (syscall, callbackStat) => (/** @type {unknown} */ target, /** @type {unknown[]} */ ...args) => {
    if (presence(target) !== null) return callbackStat.call(fs, target, ...args);
    later(callbackOf(args), missing(syscall, target));
  };
  /** @param {string} syscall @param {LooseFunction} promiseStat */
  const statPromise = (syscall, promiseStat) => async (/** @type {unknown} */ target, /** @type {unknown} */ options) => {
    if (presence(target) === null) throw missing(syscall, target);
    return await promiseStat.call(promises, target, options);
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
      if (content === undefined) return original.readFileSync.call(fs, target, options);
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
      if (content === undefined) return original.readFile.call(fs, target, ...args);
      if (content === null) later(callbackOf(args), missing("open", target));
      else later(callbackOf(args), null, encoded(content, args.length > 1 ? args[0] : undefined));
    },
    /** @param {fs.PathLike} target */
    existsSync(target) {
      const present = presence(target);
      return present === null ? false : present === true || original.existsSync(target);
    },
    /** @param {fs.PathLike} target @param {number} [mode] */
    accessSync(target, mode) {
      if (presence(target) === null) throw missing("access", target);
      original.accessSync(target, mode);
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
        callback(error, error ? undefined : visible(directory, /** @type {unknown[]} */ (entries ?? [])));
      }));
    },
  });
  Object.assign(promises, {
    /** @param {unknown} target @param {unknown} [options] */
    async readFile(target, options) {
      const content = held(target);
      if (content === undefined) return await original.promisesReadFile.call(promises, target, options);
      if (content === null) throw missing("open", target);
      return encoded(content, options);
    },
    /** @param {fs.PathLike} target @param {number} [mode] */
    async access(target, mode) {
      if (presence(target) === null) throw missing("access", target);
      await original.promisesAccess(target, mode);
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
