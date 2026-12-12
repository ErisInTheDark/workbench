/*
 * Exports:
 * - packageDirectory: the installed package directory a loaded file belongs to, or null outside node_modules.
 * - loadedPackageDirectories: every package directory this process has loaded from, in any of its threads.
 * Evaluating this module starts recording the thread's package loads, CommonJS and ESM, once per thread; process launchers
 * import it before tsx so the record is complete, and worker threads import it first so their loads reach the main thread.
 */
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BroadcastChannel, isMainThread } from "node:worker_threads";

const CHANNEL = "workbench.process.loadedPackages.v1";
// One record per thread, whichever loader (the launcher's ESM import or a kernel's tsx require) evaluated this file.
const STATE_KEY = Symbol.for(CHANNEL);

export function packageDirectory(filename) {
  const segments = filename.split(/[\\/]/u);
  const index = segments.lastIndexOf("node_modules");
  if (index < 0 || index + 1 >= segments.length) return null;
  const end = segments[index + 1].startsWith("@") ? index + 3 : index + 2;
  if (end > segments.length) return null;
  return segments.slice(0, end).join(path.sep);
}

function observe() {
  if (globalThis[STATE_KEY]) return globalThis[STATE_KEY];
  const directories = new Set();
  const channel = new BroadcastChannel(CHANNEL);
  channel.unref();
  if (isMainThread) channel.onmessage = ({ data }) => { if (typeof data === "string") directories.add(data); };
  const record = (filename) => {
    const directory = packageDirectory(filename);
    if (!directory || directories.has(directory)) return;
    directories.add(directory);
    if (!isMainThread) channel.postMessage(directory);
  };
  globalThis[STATE_KEY] = directories;
  // Late observers (a kernel spawned without its launcher) still see what CommonJS loaded before them.
  for (const filename of Object.keys(createRequire(import.meta.url).cache)) record(filename);
  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:")) record(fileURLToPath(url));
      return nextLoad(url, context);
    },
  });
  return directories;
}

const directories = observe();

export function loadedPackageDirectories() {
  return [...directories].sort();
}
