/*
 * Exports:
 * - WorkbenchFrontendCompilerOptions: repository, output, environment and compiler boundary configuration.
 * - WORKBENCH_FRONTEND_ENTRY_POINTS: browser bundles the compiler emits, by output name and client source.
 * - default WorkbenchFrontendCompiler: own frontend output, generation identity, compiler lifecycles and per-file
 *   variant-group expansions reused across rebuilds.
 */
import { createHash, randomUUID } from "node:crypto";
import { logProcess } from "workbench-shared/process/process-log";
import { type ChildProcess, spawn } from "node:child_process";
import { cp, glob, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

import WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import {
  type WorkbenchFrontendGeneration,
  WORKBENCH_STYLESHEET_GENERATION_PROPERTY,
} from "workbench-shared/frontend-generation";
import resolveWorkbenchRuntimeRoot from "./workbench-runtime-root.ts";
import WorkbenchFrontendWatcher, { type WorkbenchFrontendWatcherOptions } from "./WorkbenchFrontendWatcher.ts";
import { expandVariantGroupsInSource } from "./variant-group-source.ts";

export interface WorkbenchFrontendCompilerOptions {
  createContext?: (options: esbuild.BuildOptions) => Promise<esbuild.BuildContext>;
  stopService?: () => void | Promise<void>;
  subscribeSources?: WorkbenchFrontendWatcherOptions["subscribe"];
  environment?: NodeJS.ProcessEnv;
  logger?: WorkbenchProcessLogger;
  onDiagnostic?: (message: string) => void;
  outputDirectoryPath?: string;
  readReactDevelopmentMode?: () => boolean;
  repositoryRootPath?: string;
  spawnTailwind?: (args: readonly string[], options: {
    cwd: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"];
  }) => ChildProcess;
}

const moduleDirectoryPath = path.dirname(fileURLToPath(import.meta.url));
const defaultRepositoryRootPath = path.resolve(moduleDirectoryPath, "../..");
const require = createRequire(import.meta.url);
const tailwindCliPath = path.join(path.dirname(require.resolve("@tailwindcss/cli/package.json")), "dist", "index.mjs");
/** Browser bundles by output name (`/assets/<name>.js`), each from its source under `app/client`. */
export const WORKBENCH_FRONTEND_ENTRY_POINTS = {
  app: "browser-entry.tsx",
  "ambient-canvas": "workbench/ambient/ambient-canvas-worker.ts",
  "voice-capture": "workbench/voice/voice-capture-worklet.ts",
  "skill-components": "workbench/skills/skill-component-worker.ts",
} as const;
const FRONTEND_GENERATION_NAMESPACE = "workbench-frontend-generation";
const FRONTEND_GENERATION_MODULE_SPECIFIER = "workbench-shared/frontend-generation";
const STYLESHEET_GENERATION_PATTERN = new RegExp(
  String.raw`\n:root\{${WORKBENCH_STYLESHEET_GENERATION_PROPERTY}:[a-f0-9]{64}\}\n`,
  "gu",
);

function boundedOutput(value: string, limit = 8_000) {
  const trimmed = value.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}\n[output truncated]`;
}

function waitForExit(child: ChildProcess) {
  if (child.signalCode) return Promise.reject(new Error(`Tailwind exited after signal ${child.signalCode}.`));
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`Tailwind exited after signal ${signal}.`));
      else resolve(code ?? 1);
    });
  });
}

export default class WorkbenchFrontendCompiler {
  readonly outputDirectoryPath: string;

  private readonly appDirectoryPath: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly logger: WorkbenchProcessLogger;
  private readonly onDiagnostic: (message: string) => void;
  private readonly readReactDevelopmentMode: () => boolean;
  private readonly repositoryRootPath: string;
  private readonly staticDirectoryPath: string;
  private readonly workingDirectoryPath: string;
  private readonly generation = new AbortController();
  private readonly createContext: NonNullable<WorkbenchFrontendCompilerOptions["createContext"]>;
  private readonly stopService: NonNullable<WorkbenchFrontendCompilerOptions["stopService"]>;
  private readonly nativeServiceStopped = Promise.withResolvers<void>();
  private readonly spawnTailwind: NonNullable<WorkbenchFrontendCompilerOptions["spawnTailwind"]>;
  private readonly children = new Set<ChildProcess>();
  private readonly publicationListeners = new Set<() => void>();
  /** Each browser source's variant-group expansion keyed by its exact text, so a rebuild parses only changed files. */
  private readonly expansions = new Map<string, { source: string; result: ReturnType<typeof expandVariantGroupsInSource> }>();
  private javascriptOutput: { generation: string; files: esbuild.OutputFile[] } | null = null;
  private stylesheetOutput: { generation: string; contents: string; sourceMap: Buffer } | null = null;
  private publishing = true;
  private staticPublished = false;
  private publicationTail = Promise.resolve();
  private startTask: Promise<string> | null = null;
  private retirement: Promise<void> | null = null;
  private stylesheetGeneration: string | null = null;
  private esbuildContext: esbuild.BuildContext | null = null;
  private sourceWatcher: WorkbenchFrontendWatcher | null = null;
  private readonly subscribeSources: WorkbenchFrontendWatcherOptions["subscribe"];
  private javascriptGeneration: string | null = null;

  constructor(options: WorkbenchFrontendCompilerOptions = {}) {
    this.repositoryRootPath = path.resolve(options.repositoryRootPath ?? defaultRepositoryRootPath);
    this.appDirectoryPath = path.join(this.repositoryRootPath, "app", "client");
    this.staticDirectoryPath = path.join(this.appDirectoryPath, "static");
    this.environment = { ...process.env, ...options.environment };
    this.outputDirectoryPath = path.resolve(
      options.outputDirectoryPath ?? path.join(resolveWorkbenchRuntimeRoot(this.repositoryRootPath), "frontend"),
    );
    this.workingDirectoryPath = `${this.outputDirectoryPath}.build-${randomUUID()}`;
    this.createContext = options.createContext ?? esbuild.context;
    this.stopService = options.stopService ?? esbuild.stop;
    this.subscribeSources = options.subscribeSources;
    this.spawnTailwind = options.spawnTailwind ?? ((args, spawnOptions) => spawn(process.execPath, args, spawnOptions));
    this.readReactDevelopmentMode = options.readReactDevelopmentMode ?? (() => false);
    this.logger = options.logger ?? new WorkbenchProcessLogger();
    this.onDiagnostic = options.onDiagnostic ?? ((message) => logProcess({ source: "APP", subject: "frontend compiler", status: "warning", detail: message }));
  }

  async buildOnce() {
    this.generation.signal.throwIfAborted();
    await this.prepareStaticOutput();
    await this.runTailwindOnce();
    await this.captureStylesheetGeneration();
    await esbuild.build(this.esbuildOptions());
    return this.outputDirectoryPath;
  }

  async startWatching() {
    this.generation.signal.throwIfAborted();
    if (this.startTask || this.esbuildContext) {
      throw new Error("Workbench frontend compiler is already watching.");
    }
    const start = this.startWatchingOwned();
    this.startTask = start;
    try {
      return await start;
    } finally {
      if (this.startTask === start) this.startTask = null;
    }
  }

  private async startWatchingOwned() {
    const signal = this.generation.signal;
    try {
      await this.prepareStaticOutput();
      signal.throwIfAborted();
      const context = await this.createContext(this.esbuildOptions());
      if (signal.aborted) {
        await this.disposeContext(context);
        signal.throwIfAborted();
      }
      this.esbuildContext = context;
      const sourceWatcher = new WorkbenchFrontendWatcher({
        root: this.repositoryRootPath,
        outputs: [this.outputDirectoryPath, this.workingDirectoryPath],
        subscribe: this.subscribeSources,
        rebuild: async ({ styles }) => {
          signal.throwIfAborted();
          // A Tailwind run is a whole Node process; bundle-only changes keep the stylesheet they cannot change.
          if (styles || !this.stylesheetOutput) {
            await this.runTailwindOnce();
            await this.captureStylesheetGeneration();
          }
          await context.rebuild();
        },
        onError: error => {
          if (!signal.aborted) this.onDiagnostic(`Frontend watching failed: ${boundedOutput(error.message, 500)}`);
        },
      });
      this.sourceWatcher = sourceWatcher;
      await sourceWatcher.start();
      signal.throwIfAborted();
      return this.outputDirectoryPath;
    } catch (error) {
      this.retire();
      throw error;
    }
  }

  async close() {
    if (this.retirement) return await this.retirement;
    this.generation.abort(new Error("Workbench frontend compiler is retired."));
    this.publishing = false;
    this.publicationListeners.clear();
    const context = this.esbuildContext;
    const sourceWatcher = this.sourceWatcher;
    const children = [...this.children];
    this.esbuildContext = null;
    this.sourceWatcher = null;

    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    this.retirement = Promise.allSettled([
      sourceWatcher?.close(),
      context ? this.disposeContext(context) : undefined,
      ...children.map(child => waitForExit(child).catch((error: unknown) => {
        if (child.killed) return;
        throw error;
      })),
      this.publicationTail,
    ]).then(async (results) => {
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Compiler retirement failed.");
      await rm(this.workingDirectoryPath, { recursive: true, force: true });
    });
    await this.retirement;
  }

  async shutdown() {
    const closing = this.close();
    await this.stopService();
    this.nativeServiceStopped.resolve();
    await closing;
  }

  private disposeContext(context: esbuild.BuildContext) {
    // A force-stopped service may never answer its pending disposal RPC.
    const disposal = context.dispose().catch((error: unknown) => {
      this.onDiagnostic(`Compiler context disposal failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}`);
      throw error;
    });
    return Promise.race([disposal, this.nativeServiceStopped.promise]);
  }

  retire() {
    // Native disposal remains owned and observed, but cannot hold a user reload hostage.
    void this.close().catch((error: unknown) => {
      this.onDiagnostic(`Compiler retirement failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}`);
    });
  }

  isRetirement(error: unknown) {
    return this.generation.signal.aborted && error === this.generation.signal.reason;
  }

  async suspend() {
    this.publishing = false;
    await this.publicationTail;
  }

  async resumeAfterFailedReload() {
    this.generation.signal.throwIfAborted();
    this.publishing = true;
    await this.publishOutput();
  }

  retainPublishedGeneration(generation: WorkbenchFrontendGeneration | null) {
    this.javascriptGeneration = generation?.javascript ?? null;
    this.stylesheetGeneration = generation?.stylesheet ?? null;
  }

  getFrontendGeneration(): WorkbenchFrontendGeneration | null {
    if (!this.javascriptGeneration || !this.stylesheetGeneration) return null;
    return {
      javascript: this.javascriptGeneration,
      stylesheet: this.stylesheetGeneration,
    };
  }

  subscribe(listener: () => void) {
    if (this.generation.signal.aborted) throw new Error("Workbench frontend compiler is retired.");
    this.publicationListeners.add(listener);
    return () => { this.publicationListeners.delete(listener); };
  }

  private esbuildOptions(): esbuild.BuildOptions {
    const reactDevelopmentMode = this.readReactDevelopmentMode();
    return {
      absWorkingDir: this.repositoryRootPath,
      assetNames: "assets/[name]-[hash]",
      bundle: true,
      define: {
        // Keep this separate from the process.env object so esbuild folds React's runtime branch.
        "process.env.NODE_ENV": JSON.stringify(reactDevelopmentMode ? "development" : "production"),
        "process.env": JSON.stringify({
          WORKBENCH_CODEX_APP_SERVER_URL: this.environment.WORKBENCH_CODEX_APP_SERVER_URL,
        }),
      },
      entryPoints: Object.fromEntries(Object.entries(WORKBENCH_FRONTEND_ENTRY_POINTS)
        .map(([name, source]) => [name, path.join(this.appDirectoryPath, source)])),
      format: "esm",
      jsx: "automatic",
      loader: {
        ".gif": "file",
        ".jpeg": "file",
        ".jpg": "file",
        ".png": "file",
        ".svg": "file",
        ".wasm": "file",
      },
      logLevel: "silent",
      metafile: true,
      // Development mode keeps readable component names for React tooling; production ships the small bundle.
      minify: !reactDevelopmentMode,
      outdir: path.join(this.outputDirectoryPath, "assets"),
      platform: "browser",
      plugins: [this.esbuildLifecyclePlugin()],
      sourcemap: "linked",
      target: ["es2022"],
      write: false,
    };
  }

  private esbuildLifecyclePlugin(): esbuild.Plugin {
    let candidateGeneration = "";
    let startedAt = 0;
    let resolutionDirectories = new Set<string>();
    return {
      name: "workbench-app-lifecycle",
      setup: (build) => {
        build.onStart(() => {
          candidateGeneration = randomUUID();
          startedAt = performance.now();
          resolutionDirectories = new Set();
        });
        // Path imports only: bare ones name packages, and a file outside the repository is itself an input already watched.
        build.onResolve({ filter: /^(?:\.|\/|[A-Za-z]:[\\/])/ }, args => {
          if (args.kind === "entry-point" || !args.resolveDir) return;
          // Observe resolution locations even when an import does not exist yet.
          if (args.path.startsWith(".") || path.isAbsolute(args.path)) {
            const candidate = path.resolve(args.resolveDir, args.path);
            resolutionDirectories.add(path.dirname(candidate));
            resolutionDirectories.add(candidate);
          }
          const relative = path.relative(this.repositoryRootPath, args.resolveDir);
          if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            resolutionDirectories.add(args.resolveDir);
          }
          return undefined;
        });
        build.onResolve({ filter: /^workbench-shared\/frontend-generation$/ }, () => {
          return { namespace: FRONTEND_GENERATION_NAMESPACE, path: FRONTEND_GENERATION_MODULE_SPECIFIER };
        });
        build.onLoad({ filter: /.*/, namespace: FRONTEND_GENERATION_NAMESPACE }, () => ({
          contents: [
            `export const WORKBENCH_STYLESHEET_GENERATION_PROPERTY = ${JSON.stringify(WORKBENCH_STYLESHEET_GENERATION_PROPERTY)};`,
            `export default ${JSON.stringify(candidateGeneration)};`,
          ].join("\n"),
          loader: "js",
          watchFiles: [
            path.join(this.appDirectoryPath, "tailwind.css"),
            path.join(this.repositoryRootPath, "shared", "frontend-generation.ts"),
          ],
        }));
        build.onLoad({ filter: /\.[jt]sx?$/ }, async args => {
          const relative = path.relative(this.appDirectoryPath, args.path);
          if (relative.startsWith("..") || path.isAbsolute(relative)) return;
          const source = await readFile(args.path, "utf8");
          const transformed = this.expand(args.path, source);
          if (!transformed.map) return;
          const sourceMap = Buffer.from(transformed.map).toString("base64");
          return {
            contents: `${transformed.code}\n//# sourceMappingURL=data:application/json;base64,${sourceMap}`,
            loader: path.extname(args.path).slice(1) as esbuild.Loader,
            resolveDir: path.dirname(args.path),
            watchFiles: [args.path],
          };
        });
        build.onEnd(async (result) => {
          if (this.generation.signal.aborted) return;
          await this.sourceWatcher?.updateDependencies(
            Object.keys(result.metafile?.inputs ?? {}),
            [...resolutionDirectories],
            result.errors.length === 0,
          );
          if (this.generation.signal.aborted) return;
          if (!result.errors.length && result.outputFiles) {
            this.javascriptOutput = { generation: candidateGeneration, files: result.outputFiles };
            await this.publishOutput();
          }
          const counts = [
            ...result.errors.length ? [`${result.errors.length} error${result.errors.length === 1 ? "" : "s"}`] : [],
            ...result.warnings.length ? [`${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}`] : [],
          ];
          this.logger.log("app", {
            source: "APP", subject: "esbuild build", status: result.errors.length ? "failed" : "ok",
            elapsedMs: performance.now() - startedAt, ...counts.length ? { detail: counts.join(", ") } : {},
          });
        });
      },
    };
  }

  private async captureStylesheetGeneration() {
    const signal = this.generation.signal;
    signal.throwIfAborted();
    const stylesheetPath = path.join(this.workingDirectoryPath, "assets", "app.css");
    const current = await readFile(stylesheetPath, "utf8");
    signal.throwIfAborted();
    const source = current.replace(STYLESHEET_GENERATION_PATTERN, "\n");
    const generation = createHash("sha256").update(source).digest("hex");
    const marker = `:root{${WORKBENCH_STYLESHEET_GENERATION_PROPERTY}:${generation}}`;
    const sourceMapIndex = source.lastIndexOf("/*# sourceMappingURL=");
    const next = sourceMapIndex < 0
      ? `${source.trimEnd()}\n${marker}\n`
      : `${source.slice(0, sourceMapIndex).trimEnd()}\n${marker}\n${source.slice(sourceMapIndex)}`;
    const sourceMap = await readFile(`${stylesheetPath}.map`);
    signal.throwIfAborted();
    this.stylesheetOutput = { generation, contents: next, sourceMap };
  }

  private async prepareStaticOutput() {
    await mkdir(path.join(this.workingDirectoryPath, "assets"), { recursive: true });
    if (this.generation.signal.aborted) {
      await rm(this.workingDirectoryPath, { recursive: true, force: true });
      this.generation.signal.throwIfAborted();
    }
  }

  private publishOutput() {
    const javascript = this.javascriptOutput;
    const stylesheet = this.stylesheetOutput;
    if (!javascript || !stylesheet || !this.publishing || this.generation.signal.aborted) return Promise.resolve();
    const publication = this.publicationTail.then(async () => {
      if (!this.publishing || this.generation.signal.aborted) return;
      if (!this.staticPublished) {
        await cp(this.staticDirectoryPath, this.outputDirectoryPath, { recursive: true });
        this.staticPublished = true;
      }
      for (const file of javascript.files) {
        await mkdir(path.dirname(file.path), { recursive: true });
        await writeFile(file.path, file.contents);
      }
      const stylesheetPath = path.join(this.outputDirectoryPath, "assets", "app.css");
      await writeFile(stylesheetPath, stylesheet.contents, "utf8");
      await writeFile(`${stylesheetPath}.map`, stylesheet.sourceMap);
      const changed = this.javascriptGeneration !== javascript.generation
        || this.stylesheetGeneration !== stylesheet.generation;
      this.javascriptGeneration = javascript.generation;
      this.stylesheetGeneration = stylesheet.generation;
      if (changed) for (const listener of this.publicationListeners) {
        try { listener(); }
        catch (error) {
          const message = error instanceof Error ? error.message : "Unknown publication listener failure.";
          this.onDiagnostic(`Compiler publication notice failed: ${message.slice(0, 500)}`);
        }
      }
    });
    this.publicationTail = publication.catch(() => undefined);
    return publication;
  }

  private tailwindArguments() {
    return [
      tailwindCliPath,
      "--input",
      "-",
      "--output",
      path.join(this.workingDirectoryPath, "assets", "app.css"),
      "--cwd",
      this.appDirectoryPath,
      "--map",
      path.join(this.workingDirectoryPath, "assets", "app.css.map"),
    ];
  }

  private expand(filePath: string, source: string) {
    const key = path.resolve(filePath);
    const held = this.expansions.get(key);
    if (held?.source === source) return held.result;
    const result = expandVariantGroupsInSource(source, filePath);
    this.expansions.set(key, { source, result });
    return result;
  }

  private async runTailwindOnce() {
    this.generation.signal.throwIfAborted();
    const groupedSourcePath = path.join(this.workingDirectoryPath, "variant-groups.html");
    const groupedSources: string[] = [];
    const present = new Set<string>();
    for (const extension of ["ts", "tsx", "js", "jsx"]) {
      for await (const relativePath of glob(`**/*.${extension}`, { cwd: this.appDirectoryPath })) {
        const filePath = path.join(this.appDirectoryPath, relativePath);
        present.add(path.resolve(filePath));
        const source = await readFile(filePath, "utf8");
        const transformed = this.expand(filePath, source);
        if (transformed.map) groupedSources.push(transformed.code);
      }
    }
    for (const filePath of this.expansions.keys()) if (!present.has(filePath)) this.expansions.delete(filePath);
    this.generation.signal.throwIfAborted();
    await writeFile(groupedSourcePath, groupedSources.join("\n"), "utf8");
    const groupedSourceReference = path.relative(this.appDirectoryPath, groupedSourcePath).replaceAll("\\", "/");
    const tailwindInput = `@import "./tailwind.css";\n@source "${groupedSourceReference}";\n`;
    const child = this.spawnTailwind(this.tailwindArguments(), {
      cwd: this.appDirectoryPath,
      env: this.environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.children.add(child);
    child.once("exit", () => this.children.delete(child));
    child.once("error", () => { if (!child.pid) this.children.delete(child); });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk.toString();
    });
    const inputDone = new Promise<void>((resolve, reject) => {
      if (!child.stdin) {
        reject(new Error("Tailwind stdin is unavailable."));
        return;
      }
      child.stdin.once("error", reject);
      child.stdin.end(tailwindInput, resolve);
    });
    const [exit, input] = await Promise.allSettled([waitForExit(child), inputDone]);
    if (exit.status === "rejected") throw exit.reason;
    const exitCode = exit.value;
    if (exitCode !== 0) {
      throw new Error(`Tailwind compilation failed with exit code ${exitCode}.\n${boundedOutput(output)}`);
    }
    if (input.status === "rejected") throw input.reason;
  }

}
