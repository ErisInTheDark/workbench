/*
 * Exports:
 * - collectRequireCacheSubtree: list the cached repository modules beneath one module, excluding node_modules.
 * - collectUnchangedModules: the part of a cached subtree that may stay cached: unchanged candidates whose repository imports all stay too.
 * - releaseRetiredModules: cut every surviving path to retired module generations so they can be collected.
 * - rootLongLivedModules: load modules that outlive reloads under one permanent parent, since Node pins a module's first loader for life.
 * - readSourceSignatureSync: one source file's modification signature, for reloads that decide synchronously.
 * - createSourceTrackedModule: load one module subtree, reusing it until a source file changes, then swap in a fresh generation without leaking the old one; long-lived modules stay the process's copy.
 */
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import Module from "node:module";
import path from "node:path";

/** Node's CommonJS loader internals this file patches; every `require` goes through `_load`. */
interface CommonJsLoader {
  _load: (request: string, parent: NodeJS.Module | null | undefined, isMain: boolean) => unknown;
  _resolveFilename(request: string, parent: NodeJS.Module | null | undefined, isMain: boolean): string;
  _cache: Record<string, NodeJS.Module | undefined>;
}

interface LongLivedModuleRoot {
  readonly root: NodeJS.Module;
  readonly keeps: Set<(filename: string) => boolean>;
}

const LONG_LIVED_ROOT_KEY = Symbol.for("workbench.reload.longLivedModuleRoot.v1");
const PACKAGE_PATH = /[\\/]node_modules[\\/]/u;

function installedLongLivedRoot() {
  return Reflect.get(Module, LONG_LIVED_ROOT_KEY) as LongLivedModuleRoot | undefined;
}

/** Packages and modules a keep rule accepts; their generations belong to the process's reload graph alone. */
function isLongLivedModule(filename: string) {
  return PACKAGE_PATH.test(filename) || [...installedLongLivedRoot()?.keeps ?? []].some(rule => rule(filename));
}

/**
 * Node privately records, for life, the module that first required each module, and that record also reaches the
 * loader's original exports. A module outliving reloads (any package, or one `keep` accepts) first required by a
 * reloadable module would so pin that module's whole generation; instead it loads beneath one permanent root, and the
 * module that asked still lists it among its children. Installed once per process; later calls only add `keep` rules.
 */
export function rootLongLivedModules(keep?: (filename: string) => boolean) {
  let state = installedLongLivedRoot();
  if (!state) {
    const loader = Module as unknown as CommonJsLoader;
    const root = new Module("workbench:long-lived-modules") as NodeJS.Module;
    const installed: LongLivedModuleRoot = { root, keeps: new Set() };
    const load = loader._load;
    loader._load = function loadLongLivedBeneathRoot(this: unknown, request, parent, isMain) {
      if (!parent || isMain || parent === root) return load.call(this, request, parent, isMain);
      let filename: string;
      try {
        filename = loader._resolveFilename(request, parent, isMain);
      } catch {
        return load.call(this, request, parent, isMain);
      }
      // Builtins resolve to their names; everything else loads by the filename already resolved.
      if (!path.isAbsolute(filename)) return load.call(this, request, parent, isMain);
      if (loader._cache[filename] || !isLongLivedModule(filename)) return load.call(this, filename, parent, isMain);
      let exported: unknown;
      try {
        exported = load.call(this, filename, root, false);
      } finally {
        // The root's own children would keep every retired copy of a re-evaluated long-lived module.
        root.children.length = 0;
      }
      const loaded = loader._cache[filename];
      if (loaded && !parent.children.includes(loaded)) parent.children.push(loaded);
      return exported;
    };
    Reflect.set(Module, LONG_LIVED_ROOT_KEY, installed);
    state = installed;
  }
  if (keep) state.keeps.add(keep);
}

export function collectRequireCacheSubtree(loader: NodeJS.Require, moduleId: string, visited = new Set<string>()) {
  if (visited.has(moduleId)) return visited;
  const cachedModule = loader.cache[moduleId];
  if (!cachedModule) return visited;
  visited.add(moduleId);
  for (const child of cachedModule.children) {
    if (child?.id && !/[\\/]node_modules[\\/]/u.test(child.id)) collectRequireCacheSubtree(loader, child.id, visited);
  }
  return visited;
}

/** A kept module must never call into a retired copy of something it imports, so one dropped import drops its importers. */
export function collectUnchangedModules(loader: NodeJS.Require, subtree: ReadonlySet<string>, isUnchanged: (moduleId: string) => boolean) {
  const kept = new Set([...subtree].filter(isUnchanged));
  for (let dropped = true; dropped;) {
    dropped = false;
    for (const moduleId of kept) {
      if (!loader.cache[moduleId]!.children.some(child => subtree.has(child.id) && !kept.has(child.id))) continue;
      kept.delete(moduleId);
      dropped = true;
    }
  }
  return kept;
}

/**
 * Node appends every newly loaded module to its parent's `children` and never removes it. Without repair, the
 * non-reloadable parent of a reloaded root keeps every retired generation, and its whole module tree, alive.
 */
export function releaseRetiredModules(loader: NodeJS.Require, retired: ReadonlySet<NodeJS.Module>) {
  for (const surviving of Object.values(loader.cache)) {
    if (!surviving || !surviving.children.some(child => retired.has(child))) continue;
    // Point at the current copy so reload ownership discovery keeps seeing the same files.
    const current = surviving.children.map(child => retired.has(child) ? loader.cache[child.id] : child)
      .filter((child): child is NodeJS.Module => !!child);
    surviving.children.splice(0, surviving.children.length, ...new Set(current));
  }
  // Node also keeps each module's first parent for life, so a package first required by a retired module pins it.
  for (const surviving of Object.values(loader.cache)) {
    if (surviving?.parent && retired.has(surviving.parent)) surviving.parent = loader.cache[surviving.parent.id];
  }
  // A stray reference to one retired module must not pin the tree beneath it.
  for (const module of retired) module.children.length = 0;
}

const UNSETTLED = "unsettled";

const MISSING_SOURCE = { modifiedAtMs: 0, signature: "missing" };
const sourceSignature = (stat: { mtimeMs: number; size: number }) => ({ modifiedAtMs: stat.mtimeMs, signature: `${stat.mtimeMs}:${stat.size}` });

async function readSourceSignature(path: string) {
  try {
    return sourceSignature(await fs.stat(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return MISSING_SOURCE;
    throw error;
  }
}

export function readSourceSignatureSync(path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? sourceSignature(stat) : MISSING_SOURCE;
}

interface SourceTrackedGeneration<T> {
  readonly signatures: ReadonlyMap<string, string>;
  readonly value: T;
}

/** `moduleId` must be resolved; `loader` is the parent module's require so its `children` stay repaired. */
export function createSourceTrackedModule<T>(loader: NodeJS.Require, moduleId: string) {
  rootLongLivedModules();
  let current: SourceTrackedGeneration<T> | null = null;
  let pending: Promise<T> | null = null;
  // Retired by a load that then failed; still reachable until a successful load can release them.
  const unreleased = new Set<NodeJS.Module>();

  const isCurrent = async (generation: SourceTrackedGeneration<T>) => {
    const checks = await Promise.all([...generation.signatures].map(async ([path, signature]) => (
      signature !== UNSETTLED && (await readSourceSignature(path)).signature === signature
    )));
    return checks.every(Boolean);
  };

  const loadFresh = async (): Promise<SourceTrackedGeneration<T>> => {
    const startedAtMs = Date.now();
    // Re-evaluating a long-lived module here would split it from the copy every other owner holds.
    const owned = () => [...collectRequireCacheSubtree(loader, moduleId)].filter(id => !isLongLivedModule(id));
    for (const id of owned()) {
      unreleased.add(loader.cache[id]!);
      delete loader.cache[id];
    }
    const value = loader(moduleId) as T;
    releaseRetiredModules(loader, unreleased);
    unreleased.clear();
    const sources = owned();
    const signatures = new Map(await Promise.all(sources.map(async (path) => {
      const source = await readSourceSignature(path);
      // An edit racing this load may not be in the compiled copy, so the next load must look again.
      return [path, source.modifiedAtMs >= startedAtMs ? UNSETTLED : source.signature] as const;
    })));
    return { signatures, value };
  };

  const refresh = async () => {
    if (current && await isCurrent(current)) return current.value;
    current = await loadFresh();
    return current.value;
  };

  return {
    /** Concurrent callers share one freshness check; a failed load rejects and leaves the previous generation current. */
    load(): Promise<T> {
      pending ??= refresh().finally(() => { pending = null; });
      return pending;
    },
  };
}
