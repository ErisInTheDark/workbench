/*
 * Exports:
 * - default startBundledWorker: start a worker running one TypeScript entry from an in-memory esbuild bundle instead of a
 *   per-isolate TypeScript loader; workbench-shared is inlined, packages load through Node and count as this process's
 *   loaded packages, stacks stay source-mapped.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { build, type Plugin } from "esbuild";

const LOADED_PACKAGES = path.resolve(__dirname, "../../../shared/process/loaded-packages.mjs");

/**
 * Records its package loads for the process's reload dirt, waits for its bundle as the first message, then compiles it as a
 * CommonJS module named after the entry, so Node maps its stacks to the TypeScript sources and its package `require`s resolve
 * beside the entry.
 */
const STUB = `
require(${JSON.stringify(LOADED_PACKAGES)});
const { parentPort } = require("node:worker_threads");
parentPort.once("message", ({ entry, source }) => {
  process.setSourceMapsEnabled(true);
  const Module = require("node:module");
  const bundle = new Module(entry);
  bundle.filename = entry;
  bundle.paths = Module._nodeModulePaths(require("node:path").dirname(entry));
  bundle._compile(source, entry);
});
`;

/** Packages run as Node loads them; only workbench-shared, which ships TypeScript, joins the bundle. */
const PACKAGES_STAY_EXTERNAL: Plugin = {
  name: "packages-stay-external",
  setup(context) {
    context.onResolve({ filter: /^[^./]/ }, args => (
      args.kind === "entry-point" || /^[A-Za-z]:[\\/]/u.test(args.path) || args.path.startsWith("workbench-shared")
        ? undefined
        : { external: true }
    ));
  },
};

/** One build per entry for this reload generation; the next generation's module builds its own from current sources. */
const bundles = new Map<string, Promise<string>>();

function bundleSource(entry: string) {
  let bundle = bundles.get(entry);
  if (!bundle) {
    bundle = build({
      entryPoints: [entry],
      // Never written; it places the source map's paths beside the entry.
      outfile: `${entry}.bundle.js`,
      write: false,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: `node${process.versions.node.split(".")[0]}`,
      sourcemap: "inline",
      sourcesContent: false,
      plugins: [PACKAGES_STAY_EXTERNAL],
      logLevel: "silent",
    }).then(result => result.outputFiles[0]!.text);
    bundles.set(entry, bundle);
    bundle.catch(() => { if (bundles.get(entry) === bundle) bundles.delete(entry); });
  }
  return bundle;
}

/**
 * Starts at once, like `new Worker(entry)`: messages posted before the bundle arrives queue in order behind it, and a bundle
 * that fails to build surfaces as the worker's `error`, then the worker stops.
 */
export default function startBundledWorker(entry: URL, options: Omit<WorkerOptions, "eval"> = {}) {
  const file = fileURLToPath(entry);
  const worker = new Worker(STUB, { ...options, eval: true });
  const post = worker.postMessage.bind(worker);
  let queued: Parameters<Worker["postMessage"]>[] | null = [];
  worker.postMessage = (...args) => {
    if (queued) queued.push(args);
    else post(...args);
  };
  bundleSource(file).then((source) => {
    post({ entry: file, source });
    for (const args of queued ?? []) post(...args);
    queued = null;
  }, (error: unknown) => {
    queued = null;
    worker.emit("error", error instanceof Error ? error : new Error(String(error)));
    void worker.terminate();
  });
  return worker;
}
