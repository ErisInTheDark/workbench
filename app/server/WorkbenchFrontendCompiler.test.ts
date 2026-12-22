/*
 * No production exports. Node tests protect real Workbench browser-graph compilation without Next runtime or browser refresh machinery.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import * as esbuild from "esbuild";
import type parcelWatcher from "@parcel/watcher";
import WorkbenchTemporaryDirectory from "../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import WorkbenchFrontendCompiler, { WORKBENCH_FRONTEND_ENTRY_POINTS } from "./WorkbenchFrontendCompiler.ts";

/** Stubs every bundle but `app`, so each test writes only the browser entry it exercises. */
async function writeWorkerEntryStubs(clientDirectoryPath: string) {
  for (const [name, source] of Object.entries(WORKBENCH_FRONTEND_ENTRY_POINTS)) {
    if (name === "app") continue;
    const filePath = path.join(clientDirectoryPath, source);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, `console.log(${JSON.stringify(name)});`);
  }
}

/** A temporary repository holding a minimal client, so fake-tool compilers never publish the real app's static files. */
async function stubRepository(context: test.TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-compiler-stub-");
  context.after(() => temporary.dispose());
  const client = path.join(temporary.path, "app", "client");
  await mkdir(path.join(client, "static"), { recursive: true });
  await writeWorkerEntryStubs(client);
  await writeFile(path.join(client, "static", "index.html"), "<main></main>");
  await writeFile(path.join(client, "browser-entry.tsx"), "console.log('stub');");
  await writeFile(path.join(client, "tailwind.css"), "");
  return { outputDirectoryPath: path.join(temporary.path, ".workbench", "frontend"), repositoryRootPath: temporary.path };
}

async function assertFile(filePath: string) {
  assert.equal((await stat(filePath)).isFile(), true, `${filePath} should be a file`);
}

test("grouped classes appear in browser output and generated Tailwind CSS", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-variant-groups-");
  const repositoryRootPath = temporary.path;
  const clientDirectoryPath = path.join(repositoryRootPath, "app", "client");
  const require = createRequire(import.meta.url);
  const tailwindCssPath = path.join(path.dirname(require.resolve("tailwindcss/package.json")), "index.css")
    .replaceAll("\\", "/");
  await mkdir(path.join(clientDirectoryPath, "static"), { recursive: true });
  await writeWorkerEntryStubs(clientDirectoryPath);
  await writeFile(path.join(clientDirectoryPath, "static", "index.html"), "<div></div>");
  await writeFile(path.join(clientDirectoryPath, "browser-entry.tsx"), [
    'document.body.className = "hover:(bg-red-500 text-white) [& li > details > summary]:(flex cursor-pointer)";',
    "document.body.classList.add(`[transition:",
    "  opacity .3s,",
    "  transform .5s",
    "]`);",
  ].join("\n"));
  await writeFile(path.join(clientDirectoryPath, "tailwind.css"), `@import "${tailwindCssPath}";\n@source "./";\n`);
  const compiler = new WorkbenchFrontendCompiler({
    logger: quietLogger(),
    repositoryRootPath,
    outputDirectoryPath: path.join(repositoryRootPath, ".workbench", "frontend"),
  });
  context.after(async () => {
    await compiler.shutdown();
    await temporary.dispose();
  });

  await compiler.buildOnce();
  const javascript = await readFile(path.join(compiler.outputDirectoryPath, "assets", "app.js"), "utf8");
  const stylesheet = await readFile(path.join(compiler.outputDirectoryPath, "assets", "app.css"), "utf8");
  assert.match(stylesheet, /hover\\:bg-red-500/u);
  assert.match(stylesheet, /hover\\:text-white/u);
  assert.match(stylesheet, /li > details > summary\s*\{\s*display:\s*flex/u);
  assert.match(stylesheet, /li > details > summary\s*\{\s*cursor:\s*pointer/u);
  assert.match(stylesheet, /transition:\s*opacity\s+\.3s,\s*transform\s+\.5s/u);
  assert.match(javascript, /hover:bg-red-500 hover:text-white/u);
  assert.match(javascript, /\[&_li_>_details_>_summary\]:flex \[&_li_>_details_>_summary\]:cursor-pointer/u);
  assert.match(javascript, /\[transition:opacity_\.3s,transform_\.5s\]/u);
  const sourceMap = JSON.parse(await readFile(path.join(compiler.outputDirectoryPath, "assets", "app.js.map"), "utf8")) as {
    sources: string[];
    sourcesContent: string[];
  };
  assert.ok(sourceMap.sources.some(source => source.endsWith("app/client/browser-entry.tsx")));
  assert.ok(sourceMap.sourcesContent.some(source => source.includes("hover:(bg-red-500 text-white)")));
});

function quietLogger() {
  return new WorkbenchProcessLogger({
    color: false,
    writeError: () => undefined,
    writeOutput: () => undefined,
  });
}

function compilerTools() {
  let onStart: () => void | Promise<void> = () => {};
  let onEnd: (result: esbuild.BuildResult) => void | Promise<void> = () => {};
  let stylesheet: string | null = "body { color: red; }";
  let outputPaths: string[] = [];
  let watches = 0;
  let disposals = 0;
  const sourceObservers = new Map<string, parcelWatcher.SubscribeCallback>();
  const context = {
    async rebuild() {
      await onStart();
      const result = { errors: [], warnings: [], metafile: undefined, mangleCache: undefined, outputFiles: outputPaths.map(outputPath => ({
        path: outputPath, contents: Buffer.from("fresh javascript"), hash: "", text: "fresh javascript",
      })) };
      await onEnd(result);
      return result;
    },
    async watch() { watches++; },
    async dispose() { disposals++; },
    async cancel() {},
    async serve() { throw new Error("HTTP serving is not owned by the compiler."); },
  } as esbuild.BuildContext;
  return {
    context,
    setStylesheet(value: string | null) { stylesheet = value; },
    async subscribeSources(directory: string, callback: parcelWatcher.SubscribeCallback) {
      sourceObservers.set(directory, callback);
      return { async unsubscribe() { sourceObservers.delete(directory); } };
    },
    sourceEvent(root: string, relative: string, type: parcelWatcher.EventType = "update") {
      const callback = sourceObservers.get(root);
      assert.ok(callback, "the compiler must have an active source subscription");
      callback(null, [{ path: path.join(root, relative), type }]);
    },
    get watches() { return watches; },
    get disposals() { return disposals; },
    async createContext(options: esbuild.BuildOptions) {
      outputPaths = options.outfile ? [options.outfile] : Object.keys(options.entryPoints ?? {}).map(name => path.join(options.outdir!, `${name}.js`));
      const build: Pick<esbuild.PluginBuild, "onStart" | "onEnd" | "onResolve" | "onLoad"> = {
        onStart(callback) { onStart = callback as typeof onStart; },
        onEnd(callback) { onEnd = callback as typeof onEnd; },
        onResolve() {}, onLoad() {},
      };
      for (const plugin of options.plugins ?? []) await plugin.setup(build as esbuild.PluginBuild);
      return context;
    },
    spawnTailwind(args: readonly string[]) {
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, killed: false,
        stdin: new PassThrough(),
        kill() {
          this.killed = true;
          this.signalCode = "SIGTERM";
          child.emit("exit", null, "SIGTERM");
          return true;
        },
      });
      child.stdin.resume();
      const nextStylesheet = stylesheet;
      if (nextStylesheet === null) {
        queueMicrotask(() => { child.exitCode = 1; child.emit("exit", 1, null); });
        return child as unknown as ChildProcess;
      }
      void Promise.all([
        writeFile(args[args.indexOf("--output") + 1]!, nextStylesheet),
        writeFile(args[args.indexOf("--map") + 1]!, "{}"),
      ]).then(() => { child.exitCode = 0; child.emit("exit", 0, null); }, error => child.emit("error", error));
      return child as unknown as ChildProcess;
    },
  };
}

test("frontend watching starts without enabling esbuild content polling", async context => {
  const tools = compilerTools();
  tools.context.watch = async () => { throw new Error("esbuild content polling was enabled"); };
  const compiler = new WorkbenchFrontendCompiler({
    logger: quietLogger(), ...await stubRepository(context), createContext: tools.createContext, spawnTailwind: tools.spawnTailwind, subscribeSources: tools.subscribeSources,
  });
  context.after(async () => await compiler.close());
  await compiler.startWatching();
  assert.ok(compiler.getFrontendGeneration());
});

test("source events publish fresh CSS with JS and preserve the last pair across CSS failures", async context => {
  const { outputDirectoryPath, repositoryRootPath } = await stubRepository(context);
  const tools = compilerTools();
  let built = Promise.withResolvers<void>();
  const logger = new WorkbenchProcessLogger({
    color: false,
    writeError: () => undefined,
    writeOutput: value => {
      if (value.includes("APP esbuild build ok")) built.resolve();
    },
  });
  let failed = Promise.withResolvers<string>();
  const compiler = new WorkbenchFrontendCompiler({
    logger,
    repositoryRootPath,
    outputDirectoryPath,
    createContext: tools.createContext,
    spawnTailwind: tools.spawnTailwind,
    subscribeSources: tools.subscribeSources,
    onDiagnostic: message => failed.resolve(message),
  });
  const publications: string[] = [];
  const releasePublication = compiler.subscribe(() => {
    publications.push(compiler.getFrontendGeneration()?.stylesheet ?? "");
  });
  context.after(async () => {
    releasePublication();
    await compiler.close();
  });
  await compiler.startWatching();
  const initial = compiler.getFrontendGeneration();
  assert.ok(initial);
  assert.deepEqual(publications, [initial.stylesheet]);

  built = Promise.withResolvers<void>();
  tools.setStylesheet("body { color: blue; }");
  tools.sourceEvent(repositoryRootPath, "app/client/tailwind.css");
  await built.promise;
  const updated = compiler.getFrontendGeneration();
  assert.ok(updated);
  assert.notEqual(updated.stylesheet, initial.stylesheet);
  assert.notEqual(updated.javascript, initial.javascript);
  assert.deepEqual(publications, [initial.stylesheet, updated.stylesheet]);
  assert.match(await readFile(path.join(outputDirectoryPath, "assets/app.css"), "utf8"), /body \{ color: blue; \}/u);

  failed = Promise.withResolvers<string>();
  tools.setStylesheet(null);
  tools.sourceEvent(repositoryRootPath, "app/client/tailwind.css");
  assert.match(await failed.promise, /Tailwind compilation failed/u);
  assert.deepEqual(compiler.getFrontendGeneration(), updated);
  assert.deepEqual(publications, [initial.stylesheet, updated.stylesheet]);
  assert.match(await readFile(path.join(outputDirectoryPath, "assets/app.css"), "utf8"), /body \{ color: blue; \}/u);

  built = Promise.withResolvers<void>();
  tools.setStylesheet("body { color: green; }");
  tools.sourceEvent(repositoryRootPath, "app/client/tailwind.css");
  await built.promise;
  assert.notEqual(compiler.getFrontendGeneration()?.stylesheet, updated.stylesheet);
  assert.match(await readFile(path.join(outputDirectoryPath, "assets/app.css"), "utf8"), /body \{ color: green; \}/u);
});

test("a native source event rebuilds real esbuild output after creating a missing import", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-native-rebuild-");
  const repositoryRootPath = temporary.path;
  const client = path.join(repositoryRootPath, "app/client");
  await mkdir(path.join(client, "static"), { recursive: true });
  await writeWorkerEntryStubs(client);
  await writeFile(path.join(client, "static/index.html"), "<main></main>");
  await writeFile(path.join(client, "browser-entry.tsx"), "console.log('initial');");
  await writeFile(path.join(client, "tailwind.css"), "");
  const tools = compilerTools();
  const failed = Promise.withResolvers<void>();
  let built = Promise.withResolvers<void>();
  const compiler = new WorkbenchFrontendCompiler({
    repositoryRootPath,
    outputDirectoryPath: path.join(repositoryRootPath, ".workbench/frontend"),
    logger: quietLogger(),
    subscribeSources: tools.subscribeSources,
    spawnTailwind: tools.spawnTailwind,
    onDiagnostic: () => failed.resolve(),
    createContext: async options => esbuild.context({
      ...options,
      plugins: [
        ...options.plugins ?? [],
        { name: "observe-test-build", setup(build) { build.onEnd(result => { if (!result.errors.length) built.resolve(); }); } },
      ],
    }),
  });
  context.after(async () => {
    await compiler.close();
    await temporary.dispose();
  });
  await compiler.startWatching();
  const previous = compiler.getFrontendGeneration();
  await writeFile(path.join(client, "browser-entry.tsx"), "import { message } from './new-module'; console.log(message);");
  tools.sourceEvent(repositoryRootPath, "app/client/browser-entry.tsx");
  await failed.promise;
  assert.deepEqual(compiler.getFrontendGeneration(), previous, "failed compilation must preserve the last published output");

  built = Promise.withResolvers<void>();
  await writeFile(path.join(client, "new-module.ts"), "export const message = 'recovered native rebuild';");
  tools.sourceEvent(repositoryRootPath, "app/client/new-module.ts", "create");
  await built.promise;
  const javascript = await readFile(path.join(compiler.outputDirectoryPath, "assets/app.js"), "utf8");
  assert.match(javascript, /recovered native rebuild/u);
  assert.notEqual(compiler.getFrontendGeneration()?.javascript, previous?.javascript);
});

test("terminal compiler shutdown completes even when stopping the service leaves disposal unanswered", async t => {
  const tools = compilerTools();
  let release!: () => void;
  let stopped = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.signal.addEventListener("abort", release, { once: true });
  tools.context.dispose = () => pending;
  const compiler = new WorkbenchFrontendCompiler({
    logger: quietLogger(), ...await stubRepository(t), createContext: tools.createContext,
    subscribeSources: tools.subscribeSources,
    spawnTailwind: tools.spawnTailwind,
    stopService: () => { stopped = true; },
  });
  await compiler.startWatching();
  try {
    await compiler.shutdown();
    assert.equal(stopped, true);
  } finally {
    t.signal.removeEventListener("abort", release);
    release();
    await compiler.close();
  }
});

test("suspended compiler output stays private until its owner resumes publication", async context => {
  const { outputDirectoryPath, repositoryRootPath } = await stubRepository(context);
  await mkdir(path.join(outputDirectoryPath, "assets"), { recursive: true });
  const javascriptPath = path.join(outputDirectoryPath, "assets", "app.js");
  await writeFile(javascriptPath, "last successful javascript");
  const tools = compilerTools();
  const compiler = new WorkbenchFrontendCompiler({
    logger: quietLogger(), outputDirectoryPath, repositoryRootPath, createContext: tools.createContext, spawnTailwind: tools.spawnTailwind, subscribeSources: tools.subscribeSources,
  });
  context.after(async () => await compiler.close());
  await compiler.suspend();
  await compiler.startWatching();
  assert.equal(await readFile(javascriptPath, "utf8"), "last successful javascript");
  await compiler.resumeAfterFailedReload();
  assert.equal(await readFile(javascriptPath, "utf8"), "fresh javascript");
});

test("retirement fences context creation that completes after the compiler was replaced", async context => {
  const tools = compilerTools();
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const compiler = new WorkbenchFrontendCompiler({
    logger: quietLogger(), ...await stubRepository(context), spawnTailwind: tools.spawnTailwind,
    subscribeSources: tools.subscribeSources,
    createContext: async options => { const created = await tools.createContext(options); enter(); await gate; return created; },
  });
  context.after(async () => { release(); await compiler.close(); });
  await compiler.suspend();
  const starting = compiler.startWatching();
  const rejected = assert.rejects(starting, /retired/);
  await entered;
  compiler.retire();
  release();
  await rejected;
  assert.equal(tools.watches, 0);
  assert.equal(tools.disposals, 1);
});

test("installation roots isolate generated output from shared library configuration", () => {
  const repositoryRootPath = WorkbenchTemporaryDirectory.resolve("workbench-source-root");
  const workbenchLibraryRoot = WorkbenchTemporaryDirectory.resolve("workbench-library-root");
  const compiler = new WorkbenchFrontendCompiler({
    environment: { WORKBENCH_LIBRARY_ROOT: workbenchLibraryRoot },
    logger: quietLogger(),
    repositoryRootPath,
  });

  const other = new WorkbenchFrontendCompiler({
    environment: { WORKBENCH_LIBRARY_ROOT: workbenchLibraryRoot },
    logger: quietLogger(),
    repositoryRootPath: `${repositoryRootPath}-other`,
  });
  assert.notEqual(compiler.outputDirectoryPath, other.outputDirectoryPath);
  const relative = path.relative(repositoryRootPath, compiler.outputDirectoryPath);
  assert.equal(relative.startsWith("..") || path.isAbsolute(relative), false);
  const explicit = new WorkbenchFrontendCompiler({
    logger: quietLogger(), repositoryRootPath, outputDirectoryPath: workbenchLibraryRoot,
  });
  assert.equal(explicit.outputDirectoryPath, workbenchLibraryRoot);
});

test("watches the real browser app into static output without Next runtime imports", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-app-build-");
  const outputDirectoryPath = temporary.path;
  const diagnostics: string[] = [];
  const compiler = new WorkbenchFrontendCompiler({
    logger: quietLogger(),
    onDiagnostic: (message) => diagnostics.push(message),
    outputDirectoryPath,
  });
  context.after(async () => await compiler.shutdown());

  assert.equal(await compiler.startWatching(), outputDirectoryPath);

  await Promise.all([
    assertFile(path.join(outputDirectoryPath, "index.html")),
    assertFile(path.join(outputDirectoryPath, "manifest.webmanifest")),
    assertFile(path.join(outputDirectoryPath, "assets", "app.js")),
    assertFile(path.join(outputDirectoryPath, "assets", "app.js.map")),
    assertFile(path.join(outputDirectoryPath, "assets", "app.css")),
    assertFile(path.join(outputDirectoryPath, "assets", "app.css.map")),
    assertFile(path.join(outputDirectoryPath, "tab-icons", "active.png")),
    assertFile(path.join(outputDirectoryPath, "tab-icons", "default.png")),
    assertFile(path.join(outputDirectoryPath, "tab-icons", "default-256.png")),
    assertFile(path.join(outputDirectoryPath, "tab-icons", "questionnaire.png")),
  ]);

  const html = await readFile(path.join(outputDirectoryPath, "index.html"), "utf8");
  const mobileWebAppCapabilities = Object.fromEntries(
    [...html.matchAll(/<meta content="([^"]+)" name="((?:apple-)?mobile-web-app-capable)">/gu)]
      .map(([, content, name]) => [name, content]),
  );
  assert.deepEqual(mobileWebAppCapabilities, {
    "apple-mobile-web-app-capable": "yes",
    "mobile-web-app-capable": "yes",
  });

  const javascript = await readFile(path.join(outputDirectoryPath, "assets", "app.js"), "utf8");
  const stylesheet = await readFile(path.join(outputDirectoryPath, "assets", "app.css"), "utf8");
  const frontendGeneration = compiler.getFrontendGeneration();
  assert.ok(frontendGeneration);
  assert.match(javascript, new RegExp(frontendGeneration.javascript, "u"));
  assert.match(
    stylesheet,
    new RegExp(`--workbench-frontend-stylesheet-generation:${frontendGeneration.stylesheet}`, "u"),
  );
  assert.doesNotMatch(javascript, /from\s+["']next\/navigation["']/u);
  assert.doesNotMatch(javascript, /webpack-hmr/u);
  const sourceMap = JSON.parse(
    await readFile(path.join(outputDirectoryPath, "assets", "app.js.map"), "utf8"),
  ) as { sources?: unknown };
  assert.ok(Array.isArray(sourceMap.sources));
  assert.equal(sourceMap.sources.some((source) => (
    typeof source === "string" && /react(?:-dom)?(?:-client)?\.development\.js$/u.test(source)
  )), false);
  assert.equal(sourceMap.sources.some((source) => (
    typeof source === "string" && /react-dom-client\.production\.js$/u.test(source)
  )), true);
  await compiler.close();
  assert.deepEqual(diagnostics, []);
});
