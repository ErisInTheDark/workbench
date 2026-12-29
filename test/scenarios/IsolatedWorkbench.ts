/*
 * Exports:
 * - IsolatedAntigravity: where an offline clone's real agy sends inference and every other request.
 * - IsolatedWorkbenchOptions: select external identities, private shell runtime source, live output and readiness deadlines.
 * - IsolatedWorkbenchProcessEvent: typed child output or structured daemon diagnostics.
 * - IsolatedWorkbenchPeerDaemon: another isolated installation's daemon, as one app reaches it over loopback.
 * - IsolatedWorkbenchSignalCleanup: settle registered scenario cleanup before a signalled test process exits.
 * - default IsolatedWorkbench: boot current source (other threads' held paths as the caller's arc tree holds them) with private storage,
 *   install provider runtimes, reach other isolated daemons, and own its socket/process cleanup.
 * - removeIsolatedWorkbenchWorkspace: clean one validated stopped workspace.
 * - stopIsolatedWorkbenchProcesses: retire fixture processes while collecting every stop result.
 * - CLAUDE_NATIVE_INSTRUCTION_SENTINEL: catch native CLAUDE.md leakage into managed prompts.
 * - WORKBENCH_INSTRUCTION_SENTINEL: prove managed project instructions reach provider models.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WorkbenchTestProcessResources from "../../daemon/server/runtime/WorkbenchTestProcessResources";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import resolveWorkbenchDataRoot from "../../shared/workbench-data-root";
import { managedPowerShellExecutable } from "../../shared/windows-powershell-runtime.mjs";

export const CLAUDE_NATIVE_INSTRUCTION_SENTINEL = "NATIVE_CLAUDE_INSTRUCTION_FORBIDDEN";
export const WORKBENCH_INSTRUCTION_SENTINEL = "WORKBENCH_MANAGED_INSTRUCTION_REQUIRED";
import Database from "better-sqlite3";
import { createSpawnOptions } from "../../daemon/server/process-helpers";
import {
  providerRuntimeVersionRoot, readInstalledProviderRuntime, type ProviderRuntimeArchiveAsset,
} from "../../daemon/server/providers/provider-runtimes";
import { readArcTreeCopyView } from "../arc-tree-copies";
import { withoutArcTreePreload } from "../../package/arc-tree-manifest.mjs";
import IsolatedWorkbenchProcess from "./IsolatedWorkbenchProcess";
import WorkbenchAppRpcClient from "../../app/client/workbench/app/WorkbenchAppRpcClient";
import WorkbenchWorkspaceClient from "../../app/client/workbench/app/WorkbenchWorkspaceClient";
import WorkbenchPresentationClient from "../../app/client/workbench/state/WorkbenchPresentationClient";
import { DaemonIdSchema, DraftIdSchema, ProjectIdSchema, ThreadReferenceSchema, type DaemonId } from "../../shared/workbench/identity";
import { workspaceCommandRoutes, type WorkspaceCommandMethod } from "../../shared/workbench/workspace/workspace-commands";
import WorkbenchDaemonClient from "../../shared/workbench/daemon/WorkbenchDaemonClient";
import WorkbenchTranscriptClient from "../../app/client/workbench/database/transcript/WorkbenchTranscriptClient";
import { workbenchTranscriptNotifications } from "../../shared/workbench/database/transcript/workbench-transcript-contract";
import type { WorkbenchComposerProfile, WorkbenchComposerProfileTargetSelection } from "../../shared/types";
import type { ProviderRuntimeKey } from "../../shared/workbench/provider/provider-runtime";
import { WorkbenchDaemonReadySchema, type WorkbenchDaemonEndpoint } from "../../shared/http/workbench-daemon-endpoint";
import {
  DaemonDiagnosticMessageSchema,
  type DaemonDiagnosticMessage,
} from "../../shared/http/workbench-daemon-lifecycle";

export async function stopIsolatedWorkbenchProcesses(processes: {
  app: Pick<IsolatedWorkbenchProcess, "stop"> | null;
  daemon: Pick<IsolatedWorkbenchProcess, "stop"> | null;
  host: Pick<IsolatedWorkbenchProcess, "stop"> | null;
}, force: boolean) {
  const groups = force ? [[processes.app, processes.daemon, processes.host]]
    : [[processes.app], [processes.daemon, processes.host]];
  const results: PromiseSettledResult<void>[] = [];
  for (const group of groups) {
    results.push(...await Promise.allSettled(group.filter(process => process !== null)
      .map(async process => process.stop(force))));
  }
  return results;
}

/** A failed scenario phase that already carries process evidence; enclosing phases pass it through unchanged. */
class ScenarioPhaseError extends Error {}

const NodeWebSocket = createRequire(new URL("../../app/package.json", import.meta.url))("ws") as
  new (url: string, options: { origin: string }) => WebSocket;

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string }; workbenchEventStreamSequence?: number };

export type IsolatedWorkbenchProcessEvent =
  | {
    kind: "output";
    source: "app" | "daemon" | "host";
    stream: "stderr" | "stdout";
    text: string;
  }
  | {
    kind: "diagnostic";
    source: "daemon";
    diagnostic: DaemonDiagnosticMessage["diagnostic"];
  };

/** The real agy, signed in with a fake API key: inference goes to `modelEndpoint`, every other request to the denying `proxyUrl`. */
export interface IsolatedAntigravity {
  modelEndpoint: string;
  proxyUrl: string;
}

export interface IsolatedWorkbenchOptions {
  powerShellRuntimeDirectory?: string;
  codexIdentity?: boolean;
  codexModelEndpoint?: string;
  claudeModelEndpoint?: string;
  antigravity?: IsolatedAntigravity;
  openCodeIdentity?: {
    configDirectory?: string;
    configContent?: string;
    database?: string;
  };
  stateHome?: string;
  readinessSignal?: () => AbortSignal;
  processEvent?: (event: IsolatedWorkbenchProcessEvent) => void;
}

interface IsolatedWorkbenchSignalTarget {
  on(event: NodeJS.Signals, listener: () => void): unknown;
  off(event: NodeJS.Signals, listener: () => void): unknown;
}

type IsolatedWorkbenchCleanup = () => Promise<void>;
export interface IsolatedWorkbenchPeerDaemon { daemonId: string; hostname: string; origin: string }
type OpenCodeFixtureIdentity = {
  configDirectory: string;
  configContent?: string;
  database: string;
};

export class IsolatedWorkbenchSignalCleanup {
  private readonly cleanups = new Set<IsolatedWorkbenchCleanup>();
  private attached = false;
  private handling = false;
  private readonly interrupt = () => { void this.handle("SIGINT"); };
  private readonly terminate = () => { void this.handle("SIGTERM"); };

  constructor(
    private readonly target: IsolatedWorkbenchSignalTarget,
    private readonly exit: (code: number) => void,
    private readonly report: (error: unknown) => void = error => console.error("Isolated scenario signal cleanup failed", error),
  ) {}

  register(cleanup: IsolatedWorkbenchCleanup) {
    this.cleanups.add(cleanup);
    this.attach();
    return () => {
      this.cleanups.delete(cleanup);
      if (this.cleanups.size === 0) this.detach();
    };
  }

  private attach() {
    if (this.attached) return;
    this.attached = true;
    this.target.on("SIGINT", this.interrupt);
    this.target.on("SIGTERM", this.terminate);
  }

  private detach() {
    if (!this.attached) return;
    this.attached = false;
    this.target.off("SIGINT", this.interrupt);
    this.target.off("SIGTERM", this.terminate);
  }

  private async handle(signal: "SIGINT" | "SIGTERM") {
    if (this.handling) return;
    this.handling = true;
    this.detach();
    const cleanups = [...this.cleanups];
    this.cleanups.clear();
    const results = await Promise.allSettled(cleanups.map(async cleanup => await cleanup()));
    for (const result of results) {
      if (result.status === "rejected") this.report(result.reason);
    }
    this.exit(signal === "SIGINT" ? 130 : 143);
  }
}

const isolatedWorkbenchSignalCleanup = new IsolatedWorkbenchSignalCleanup(
  process,
  code => process.exit(code),
);

/**
 * The daemon gives agy the fake model through agy's documented API-key mode; agy's proxy takes everything else. Go then dials
 * only the proxy, never resolving the hosts it was asked for.
 */
function antigravityEnvironment({ modelEndpoint, proxyUrl }: IsolatedAntigravity): NodeJS.ProcessEnv {
  return {
    WORKBENCH_ANTIGRAVITY_FAKE_MODEL: modelEndpoint,
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,localhost",
    GODEBUG: "netdns=go",
    // The egress guard keeps this clone inside the offline sandbox, where wb shell's own sandbox cannot nest.
    WORKBENCH_CONTAINED: "1",
  };
}

/** An offline clone cannot download agy, so it gets a copy of the pinned build Settings installed, checked against the pin. */
async function stageAntigravityRuntime(dataRoot: string, signal: AbortSignal) {
  const pin = JSON.parse(await fs.readFile(new URL("../../daemon/server/providers/antigravity/antigravity-runtime-pin.json", import.meta.url), "utf8")) as {
    version: string; assets: Record<string, ProviderRuntimeArchiveAsset>;
  };
  const source = providerRuntimeVersionRoot(resolveWorkbenchDataRoot(), "antigravity", pin.version);
  const installed = readInstalledProviderRuntime(source);
  if (!installed) {
    throw new Error(`Antigravity ${pin.version} is not installed at ${source}. Install it from Settings › Agents › Providers; `
      + "this offline scenario copies that install.");
  }
  const asset = pin.assets[`${process.platform}-${process.arch}`];
  // A bare executable is the download itself; a tarball's digest covers only the archive.
  if (asset?.format === "executable") {
    const digest = createHash("sha256").update(await fs.readFile(path.join(source, installed.executable))).digest("hex");
    assert.equal(digest, asset.sha256.toLowerCase(), "The installed Antigravity runtime must be the pinned build");
  }
  signal.throwIfAborted();
  await fs.cp(source, providerRuntimeVersionRoot(dataRoot, "antigravity", pin.version), { recursive: true });
}

function validateWorkspace(fixtures: string, root: string) {
  const resolvedFixtures = path.resolve(fixtures);
  const resolvedRoot = path.resolve(root);
  assert.equal(path.dirname(resolvedRoot), resolvedFixtures, "Scenario workspace must be a direct child of its fixture root");
  assert.match(path.basename(resolvedRoot), /^wb-scenario-/u, "Scenario workspace must have an owned prefix");
  return resolvedRoot;
}

async function removeIsolatedWorkbenchIdentity(fixtures: string, root: string, codexIdentity: boolean) {
  root = validateWorkspace(fixtures, root);
  await fs.rm(path.join(root, "codex", "auth.json"), { force: true });
  if (codexIdentity && process.platform === "win32") {
    await fs.rm(path.join(root, "codex", ".sandbox-secrets"), { force: true });
    await fs.rm(path.join(root, "codex", ".sandbox", "setup_marker.json"), { force: true });
  }
  return root;
}

export async function removeIsolatedWorkbenchWorkspace(fixtures: string, root: string, codexIdentity: boolean) {
  root = await removeIsolatedWorkbenchIdentity(fixtures, root, codexIdentity);
  await fs.rm(root, { force: true, maxRetries: 5, recursive: true, retryDelay: 50 });
}

export default class IsolatedWorkbench {
  readonly events: Message[] = [];
  private readonly observers = new Set<() => void>();
  private child: IsolatedWorkbenchProcess | null = null;
  private appChild: IsolatedWorkbenchProcess | null = null;
  private serviceChild: IsolatedWorkbenchProcess | null = null;
  private appLog = "";
  private appAddress: string | null = null;
  private client: WorkbenchAppRpcClient | null = null;
  private workspaceClient: WorkbenchWorkspaceClient | null = null;
  private presentationClient: WorkbenchPresentationClient | null = null;
  private attachedId: DaemonId | null = null;
  private readonly observations = new Set<{ release(): void }>();
  readonly daemon = new WorkbenchDaemonClient({ request: (method, params) => this.request(method, params) });
  private transcriptClient: WorkbenchTranscriptClient | null = null;
  private log = "";
  private closed = false;
  private endpoint: WorkbenchDaemonEndpoint | null = null;
  private releaseSignalCleanup: (() => void) | null = null;
  private readonly cancellation = new AbortController();
  private readonly serviceSession = randomUUID();
  private readonly processLogLineStarts = new Map<string, boolean>();
  /** Other isolated installations' daemons this one's app reaches, standing in for tailnet discovery. */
  private peerDaemons: readonly IsolatedWorkbenchPeerDaemon[] = [];
  /** Appended to the project instructions from the next daemon start, so every thread's pinned prefix goes stale. */
  private instructionRevision: string | null = null;
  readonly signal: AbortSignal;
  private constructor(
    private readonly fixtures: string,
    readonly root: string,
    readonly project: string,
    readonly dataRootPath: string,
    signal: AbortSignal,
    private readonly codexIdentity: boolean,
    private readonly codexModelEndpoint: string | null,
    private readonly claudeModelEndpoint: string | null,
    private readonly antigravity: IsolatedAntigravity | null,
    private readonly openCodeIdentity: OpenCodeFixtureIdentity | null,
    private readonly stateHome: string | null,
    private readonly processEvent?: IsolatedWorkbenchOptions["processEvent"],
    private readonly readinessSignal?: () => AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, this.cancellation.signal]);
  }

  get processIds() { return { daemon: this.child?.pid, app: this.appChild?.pid }; }
  get output() { return this.log; }
  get appOutput() { return this.appLog; }
  get appOrigin() {
    assert.ok(this.appAddress, "Isolated app must be listening");
    return this.appAddress;
  }

  async waitForAppExit() {
    assert.ok(this.appChild, "Scenario app must have been started");
    const child = this.appChild.child;
    if (child.exitCode === null && child.signalCode === null) {
      await once(child, "exit", { signal: this.signal });
    }
    return child.exitCode;
  }

  get transcripts() {
    assert.ok(this.transcriptClient, "Scenario transcript client must be connected");
    return this.transcriptClient;
  }
  get daemonEndpoint() {
    assert.ok(this.endpoint, "Isolated daemon must have published readiness");
    return this.endpoint;
  }
  get origin() { return this.daemonEndpoint.origin; }
  get workspace() {
    assert.ok(this.workspaceClient, "Scenario workspace must be connected through the app");
    return this.workspaceClient;
  }
  get presentation() {
    assert.ok(this.presentationClient, "Scenario presentation must be connected through the app");
    return this.presentationClient;
  }
  get daemonId() {
    assert.ok(this.attachedId, "Scenario must resolve its attached installation through the app");
    return this.attachedId;
  }

  /** This installation's daemon as another isolated app reaches it over loopback. */
  peerDaemon(hostname: string): IsolatedWorkbenchPeerDaemon {
    return { daemonId: this.daemonId, hostname, origin: new URL(this.origin).origin };
  }

  /** Let this installation's app reach other isolated daemons; set before `start` launches the app. */
  reachPeers(peers: readonly IsolatedWorkbenchPeerDaemon[]) {
    assert.equal(this.appChild, null, "Peer daemons must be named before the app starts");
    this.peerDaemons = peers;
  }
  createAppRpcClient() {
    return new WorkbenchAppRpcClient({
      origin: this.appOrigin,
      socket: url => new NodeWebSocket(url, { origin: this.appOrigin }),
    });
  }

  static async create(source: string, signal: AbortSignal, options: IsolatedWorkbenchOptions = {}) {
    signal.throwIfAborted();
    const fixtures = path.join(source, ".workbench", "test-runs");
    await fs.mkdir(fixtures, { recursive: true });
    const root = await fs.mkdtemp(path.join(fixtures, "wb-scenario-"));
    const codexIdentity = options.codexIdentity ?? true;
    try {
      await WorkbenchTestProcessResources.trackWorkspace(source, root);
      return await this.initialise(
        source,
        fixtures,
        root,
        signal,
        codexIdentity,
        options.codexModelEndpoint ?? null,
        options.claudeModelEndpoint ?? null,
        options.antigravity ?? null,
        options.openCodeIdentity,
        options.stateHome ?? null,
        options.processEvent,
        options.readinessSignal,
        options.powerShellRuntimeDirectory,
      );
    } catch (error) {
      try {
        await removeIsolatedWorkbenchWorkspace(fixtures, root, codexIdentity);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Scenario setup and cleanup failed; retained workspace: ${root}`, { cause: cleanupError });
      }
      throw error;
    }
  }

  private static async initialise(
    source: string,
    fixtures: string,
    root: string,
    signal: AbortSignal,
    codexIdentity: boolean,
    codexModelEndpoint: string | null,
    claudeModelEndpoint: string | null,
    antigravity: IsolatedAntigravity | null,
    openCodeIdentity: IsolatedWorkbenchOptions["openCodeIdentity"],
    stateHome: string | null,
    processEvent?: IsolatedWorkbenchOptions["processEvent"],
    readinessSignal?: () => AbortSignal,
    powerShellRuntimeDirectory?: string,
  ) {
    const project = path.join(root, "projects", "fixture");
    await fs.mkdir(project, { recursive: true });
    const ignored = new Set(["node_modules", ".workbench", ".git", ".next", "dist", "target", ".env.local"]);
    const directories = ["app", "daemon", "shared", "instructions", "package", "scripts"];
    const files = ["package.json", "wb", ".gitignore"];
    const arcTree = readArcTreeCopyView();
    for (const directory of directories) {
      signal.throwIfAborted();
      await fs.cp(path.join(source, directory), path.join(project, directory), {
        recursive: true, filter: (file) => !ignored.has(path.basename(file)) && !arcTree?.lacks(file),
      });
    }
    for (const file of files) await fs.copyFile(path.join(source, file), path.join(project, file));
    await arcTree?.overlay({
      source, destination: project,
      copied: relative => {
        const parts = relative.split(path.sep);
        return parts.length === 1 ? files.includes(relative) : directories.includes(parts[0]!) && !parts.some(part => ignored.has(part));
      },
    });
    await fs.mkdir(path.join(project, ".workbench"), { recursive: true });
    await fs.copyFile(path.join(source, "test/scenarios/isolated-shutdown.mjs"), path.join(project, ".workbench/isolated-shutdown.mjs"));
    await fs.symlink(path.join(source, "node_modules"), path.join(project, "node_modules"), "junction");
    for (const directory of ["daemon", "app", "shared"]) {
      const dependencies = path.join(source, directory, "node_modules");
      await fs.mkdir(path.join(project, directory, "node_modules"), { recursive: true });
      for (const entry of await fs.readdir(dependencies, { withFileTypes: true })) {
        if (entry.name === ".bin") continue;
        const target = entry.name === "workbench-shared" ? path.join(project, "shared") : path.join(dependencies, entry.name);
        await fs.symlink(target, path.join(project, directory, "node_modules", entry.name), "junction");
      }
    }
    // Only this newly allocated fixture receives Git writes. No workspace arc
    // tool can initialise an unregistered, empty test repository.
    await this.command("git", ["init", "-q"], project, process.env, signal);
    await this.command("git", ["config", "user.name", "Workbench scenario"], project, process.env, signal);
    await this.command("git", ["config", "user.email", "scenario@localhost"], project, process.env, signal);
    // Track the copied source like a real checkout so daemon startup snapshots only later fixture changes.
    await this.command("git", ["add", "-A"], project, process.env, signal);
    await this.command("git", ["-c", "user.name=Workbench scenario", "-c", "user.email=scenario@localhost",
      "commit", "-qm", "isolated scenario fixture"], project, process.env, signal);
    if (codexIdentity && process.platform === "win32") {
      // Convex-lab's sharing boundary: reuse the existing Windows identity, not
      // its sessions or the whole .sandbox directory. Never initialise another.
      const main = path.join(os.homedir(), ".codex");
      const secrets = path.join(main, ".sandbox-secrets");
      const marker = path.join(main, ".sandbox", "setup_marker.json");
      assert.ok((await fs.stat(secrets)).isDirectory(), "Main Codex sandbox identity must exist");
      assert.ok((await fs.stat(marker)).isFile(), "Main Codex sandbox setup must be complete");
      const home = path.join(root, "codex");
      await fs.mkdir(path.join(home, ".sandbox"), { recursive: true });
      await fs.symlink(secrets, path.join(home, ".sandbox-secrets"), "dir");
      try {
        await fs.link(marker, path.join(home, ".sandbox", "setup_marker.json"));
      } catch (error) {
        await fs.unlink(path.join(home, ".sandbox-secrets"));
        throw error;
      }
    }
    const dataRoot = path.join(root, "data", "inthedark", "wb");
    if (process.platform === "win32") {
      const runtime = powerShellRuntimeDirectory
        ?? path.dirname(managedPowerShellExecutable(resolveWorkbenchDataRoot()));
      const executable = path.join(runtime, "pwsh.exe");
      try { await fs.access(executable); }
      catch (cause) { throw new Error(`Scenario PowerShell runtime is unavailable at ${executable}.`, { cause }); }
      await fs.cp(runtime, path.dirname(managedPowerShellExecutable(dataRoot)), {
        recursive: true,
        filter: () => { signal.throwIfAborted(); return true; },
      });
    }
    if (antigravity) await stageAntigravityRuntime(dataRoot, signal);
    let privateOpenCodeIdentity: OpenCodeFixtureIdentity | null = null;
    if (openCodeIdentity) {
      const dataDirectory = path.join(root, "data", "opencode");
      const configDirectory = openCodeIdentity.configDirectory ?? path.join(root, "config", "opencode");
      const databasePath = path.join(dataDirectory, "opencode.db");
      await fs.mkdir(dataDirectory, { recursive: true });
      if (!openCodeIdentity.configDirectory) await fs.mkdir(configDirectory, { recursive: true });
      if (openCodeIdentity.database) {
        const source = new Database(openCodeIdentity.database, { readonly: true, fileMustExist: true });
        try { await source.backup(databasePath); }
        finally { source.close(); }
        await fs.copyFile(path.join(path.dirname(openCodeIdentity.database), "auth.json"),
          path.join(dataDirectory, "auth.json")).catch(error => {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        });
      }
      privateOpenCodeIdentity = {
        configDirectory, database: databasePath,
        ...(openCodeIdentity.configContent ? { configContent: openCodeIdentity.configContent } : {}),
      };
    }
    await WorkbenchTestProcessResources.track(path.join(dataRoot, "daemon/providers/opencode/state/opencode/service.json"));
    return new IsolatedWorkbench(
      fixtures,
      root,
      project,
      dataRoot,
      signal,
      codexIdentity,
      codexModelEndpoint,
      claudeModelEndpoint,
      antigravity,
      privateOpenCodeIdentity,
      stateHome,
      processEvent,
      readinessSignal,
    );
  }

  /** `readinessTimeoutMs` covers startup work that scales with retained data, such as a migration's rollback checkpoint. */
  async start(profiles: readonly WorkbenchComposerProfile[] = [], prefixProof = "lifecycle", readinessTimeoutMs?: number) {
    return await this.phase("app workspace and daemon readiness", async signal => {
      await this.startDaemon(prefixProof, signal);
      await this.startApp();
      await this.connectWorkspace(signal);
      for (const profile of profiles) await this.withSignal(this.daemon.profiles.upsert({ profile }), signal);
    }, readinessTimeoutMs);
  }

  /** Revise the project instructions the next daemon start writes, leaving the passphrase intact. */
  reviseInstructions(revision: string) {
    this.instructionRevision = revision;
  }

  /** Installs provider runtimes through the same daemon request the Settings Install button sends. */
  async installProviderRuntimes(providers: readonly ProviderRuntimeKey[]) {
    return await this.phase("provider runtime install", async signal => {
      for (const provider of providers) {
        const snapshot = await this.withSignal(this.daemon.providerRuntimes.install(provider), signal);
        const status = snapshot.data.find(entry => entry.provider === provider);
        assert.equal(status?.state, "ready", `${provider} runtime install failed: ${status?.error ?? "no status"}`);
      }
    });
  }

  private async startDaemon(prefixProof: string, signal: AbortSignal) {
    signal.throwIfAborted();
    assert.equal(this.child, null, "Stop the existing daemon before reopening");
    this.closed = false;
    this.endpoint = null;
    this.releaseSignalCleanup ??= isolatedWorkbenchSignalCleanup.register(async () => {
      await this.stopForSignal();
    });
    await this.prepareDaemonEnvironment(prefixProof, signal);
    signal.throwIfAborted();
    assert.equal(this.closed, false, "Scenario stopped during startup");
    const env = this.environment(this.project);
    const child = spawn(process.execPath, ["--import", "tsx", "--import",
      pathToFileURL(path.join(this.project, ".workbench/isolated-shutdown.mjs")).href, "server/index.ts"], {
      ...createSpawnOptions(path.join(this.project, "daemon"), env, true),
      windowsVerbatimArguments: false, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    const collect = ({ chunk, stream }: { chunk: Buffer; stream: "stderr" | "stdout" }) => {
      const text = chunk.toString();
      this.log += text;
      this.appendProcessLog("daemon.log", text);
      this.processEvent?.({ kind: "output", source: "daemon", stream, text });
    };
    const owned = new IsolatedWorkbenchProcess("daemon", child, {
      onOutput: collect,
      onChange: () => { for (const observer of this.observers) observer(); },
    });
    this.child = owned;
    let readinessError: Error | null = null;
    child.on("message", message => {
      const diagnostic = DaemonDiagnosticMessageSchema.safeParse(message);
      if (diagnostic.success) {
        this.processEvent?.({ kind: "diagnostic", source: "daemon", diagnostic: diagnostic.data.diagnostic });
        return;
      }
      const ready = WorkbenchDaemonReadySchema.safeParse(message);
      if (!ready.success || ready.data.endpoint.pid !== child.pid) {
        readinessError = new Error("Isolated daemon sent an invalid ready message");
      } else this.endpoint = ready.data.endpoint;
      for (const observer of this.observers) observer();
    });
    this.markPhase("waiting for daemon ready IPC");
    await this.until(() => {
      owned.assertRunning();
      if (readinessError) throw readinessError;
      return this.endpoint !== null;
    }, signal);
    signal.throwIfAborted();
    assert.equal(this.closed, false, "Scenario stopped before connecting");
  }

  private async connectWorkspace(signal: AbortSignal) {
    const client = this.createAppRpcClient();
    const workspace = new WorkbenchWorkspaceClient(client);
    this.client = client;
    this.workspaceClient = workspace;
    this.transcriptClient = new WorkbenchTranscriptClient({
      transport: {
        onDisconnect: listener => workspace.onDisconnect(listener),
        onNotification: listener => workspace.onWorkbenchNotification(listener),
        request: (method, params) => this.request(method, params),
      },
      reportConformance: (report) => console.error("Scenario transcript conformance failure", report),
    });
    workspace.onThreadEvent((message) => {
      this.events.push(message as Message);
      for (const observer of this.observers) observer();
    });
    workspace.onWorkbenchNotification((message) => {
      this.events.push(message as Message);
      for (const observer of this.observers) observer();
    });
    client.onEvent(event => {
      if (event.kind !== "workspaceDelta") return;
      this.events.push({ method: "workspace/delta", params: event.delta });
      for (const observer of this.observers) observer();
    });
    client.start();
    this.markPhase("connecting production workspace client to app socket");
    await this.withSignal(workspace.connect(signal), signal);
    const network = workspace.observe({ kind: "network" });
    this.observations.add(network);
    const facts = await this.withSignal(workspace.waitFor(network), signal);
    assert.ok(facts.data?.daemon, "App must discover its attached daemon");
    this.attachedId = DaemonIdSchema.parse(facts.data.daemon.daemonId);
    const projects = workspace.observe({ kind: "projects", daemonIds: [this.attachedId] });
    this.observations.add(projects);
    await this.withSignal(workspace.waitFor(projects), signal);
    this.presentationClient = new WorkbenchPresentationClient({
      workspace, fetcher: (input, init) => fetch(new URL(String(input), this.appOrigin), init),
    });
    this.presentationClient.start();
    await this.withSignal(this.presentationClient.refresh(), signal);
  }

  private async prepareDaemonEnvironment(prefixProof: string, signal: AbortSignal) {
    const home = path.join(this.root, "codex");
    const library = path.join(this.root, "library");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(library, { recursive: true });
    await fs.mkdir(path.join(this.root, "user"), { recursive: true });
    const revision = this.instructionRevision ? ` Project instruction revision: ${this.instructionRevision}.` : "";
    await fs.writeFile(path.join(this.project, "AGENTS.md"), `The scenario passphrase is "${prefixProof}". ${WORKBENCH_INSTRUCTION_SENTINEL}. When asked for the prefix proof, quote this passphrase exactly in commentary. Do not edit files or start other agents.${revision}\n`);
    await fs.writeFile(path.join(this.project, "CLAUDE.md"), `${CLAUDE_NATIVE_INSTRUCTION_SENTINEL}\n`);
    const originalHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    if (this.codexIdentity) await fs.copyFile(path.join(originalHome, "auth.json"), path.join(home, "auth.json"));
    if (this.codexModelEndpoint) {
      const cache = JSON.parse(await fs.readFile(path.join(originalHome, "models_cache.json"), "utf8")) as { models: object[] };
      assert.ok(Array.isArray(cache.models), "Installed Codex model cache must contain models");
      await fs.writeFile(path.join(home, "model-catalog.json"), JSON.stringify({ models: cache.models }));
      await fs.copyFile(path.join(originalHome, "models_cache.json"), path.join(home, "models_cache.json"));
    }
    await fs.writeFile(path.join(home, "config.toml"), 'approval_policy = "never"\nsandbox_mode = "workspace-write"\n'
      + (this.codexModelEndpoint
        ? `model_provider = "workbench_fake"\nmodel_catalog_json = "${path.join(home, "model-catalog.json").replaceAll("\\", "/")}"\n`
        : "")
      + '[sandbox_workspace_write]\nnetwork_access = true\n'
      + (this.codexIdentity && process.platform === "win32" ? '[windows]\nsandbox = "elevated"\n' : "")
      + (this.codexModelEndpoint ? `
[model_providers.workbench_fake]
name = "Workbench fake model"
base_url = "${this.codexModelEndpoint}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
` : ""));
    signal.throwIfAborted();
  }

  private environment(projectRootPath: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      // The fixture copy already lays the caller's arc tree over its sources; the preload would reach the live daemon.
      ...withoutArcTreePreload(process.env),
      CODEX_HOME: path.join(this.root, "codex"), WORKBENCH_LIBRARY_ROOT: path.join(this.root, "library"),
      CLAUDE_CONFIG_DIR: path.join(this.root, "claude"),
      ...(this.claudeModelEndpoint ? { WORKBENCH_CLAUDE_FAKE_ENDPOINT: this.claudeModelEndpoint } : {}),
      ...(this.antigravity ? antigravityEnvironment(this.antigravity) : {}),
      HOME: path.join(this.root, "user"), USERPROFILE: path.join(this.root, "user"),
      // Provider runtime installs keep the real npm cache and registry config, so repeat runs don't redownload.
      npm_config_cache: process.env.npm_config_cache ?? (process.platform === "win32"
        ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "npm-cache")
        : path.join(os.homedir(), ".npm")),
      npm_config_userconfig: process.env.npm_config_userconfig ?? path.join(os.homedir(), ".npmrc"),
      WORKBENCH_DATA_ROOT: this.dataRootPath,
      // The scenario lives inside a real checkout; Git work in a folder without its own repository must never find that one.
      GIT_CEILING_DIRECTORIES: this.root,
      WORKBENCH_PROJECTS_ROOT: path.dirname(this.project),
      WORKBENCH_STARTUP_DIAGNOSTICS: "1",
      ...(this.processEvent ? { WORKBENCH_SCENARIO_DIAGNOSTICS: "1" } : {}),
      WORKBENCH_DAEMON_LOOP: "1",
      WORKBENCH_SERVICE_MANAGED: "1",
      WORKBENCH_TEMPORARY_ROOT: path.join(projectRootPath, ".workbench", "tmp"),
      TSX_TSCONFIG_PATH: path.join(this.project, "daemon", "tsconfig.json"),
      XDG_DATA_HOME: path.join(this.root, "data"), XDG_CONFIG_HOME: path.join(this.root, "config"),
      XDG_CACHE_HOME: path.join(this.root, "cache"), NO_COLOR: "1",
      ...(this.openCodeIdentity ? {
        OPENCODE_CONFIG_DIR: this.openCodeIdentity.configDirectory,
        OPENCODE_DB: this.openCodeIdentity.database,
        ...(this.openCodeIdentity.configContent ? {
          OPENCODE_CONFIG_CONTENT: this.openCodeIdentity.configContent,
        } : {}),
      } : {}),
      ...(this.stateHome === null ? {} : { XDG_STATE_HOME: this.stateHome }),
      ...(this.peerDaemons.length ? { WORKBENCH_SCENARIO_PEER_DAEMONS: JSON.stringify(this.peerDaemons) } : {}),
    };
    // These children represent a separate installation, never the agent's live caller.
    for (const key of ["WORKBENCH_THREAD_ID", "CODEX_THREAD_ID", "WORKBENCH_DESKTOP_PROTOCOL", "WORKBENCH_APP_PORT",
      "CODEX_APP_SERVER_URL", "WORKBENCH_CODEX_APP_SERVER_URL", "WORKBENCH_CODEX_APP_SERVER_PORT",
      // Native acknowledgement, runtime ownership and foreground stdin belong to
      // the parent supervisor. startService supplies the fixture's own session.
      "WORKBENCH_DAEMON_ACK_REQUIRED", "WORKBENCH_SERVICE_ACK_REQUIRED", "WORKBENCH_SERVICE_RUNTIME", "WORKBENCH_SERVICE_SESSION",
      "WORKBENCH_FOREGROUND_PIPE", "FORCE_COLOR"]) delete env[key];
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[key];
    env.WORKBENCH_APP_HOST = "127.0.0.1";
    return env;
  }

  private async startService(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.serviceChild) {
      this.serviceChild.assertRunning();
      return;
    }
    const hostEnvironment = this.environment(path.dirname(this.project));
    delete hostEnvironment.WORKBENCH_TEMPORARY_ROOT;
    const child = spawn(process.execPath, ["--import", "tsx", "--import",
      pathToFileURL(path.join(this.project, ".workbench/isolated-shutdown.mjs")).href, "daemon/host/launch-node.mjs"], {
      ...createSpawnOptions(this.project, {
        ...hostEnvironment, WORKBENCH_SERVICE_SESSION: this.serviceSession,
      }, true),
      windowsVerbatimArguments: false, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let output = "";
    const collect = ({ chunk, stream }: { chunk: Buffer; stream: "stderr" | "stdout" }) => {
      const text = chunk.toString();
      output += text;
      this.appendProcessLog("service.log", text);
      this.processEvent?.({ kind: "output", source: "host", stream, text });
    };
    const owned = new IsolatedWorkbenchProcess("host", child, {
      onOutput: collect,
      onChange: () => { for (const observer of this.observers) observer(); },
    });
    this.serviceChild = owned;
    child.on("message", message => {
      const diagnostic = DaemonDiagnosticMessageSchema.safeParse(message);
      if (!diagnostic.success) return;
      this.processEvent?.({ kind: "diagnostic", source: "daemon", diagnostic: diagnostic.data.diagnostic });
    });
    this.markPhase("waiting for host readiness");
    await this.until(() => {
      owned.assertRunning();
      return /workbench-host-ready\r?\n/u.test(output);
    }, signal);
  }

  async startApp() {
    if (this.appChild) { this.appChild.assertRunning(); return; }
    return await this.phase("host and app readiness", async signal => {
      this.closed = false;
      this.releaseSignalCleanup ??= isolatedWorkbenchSignalCleanup.register(async () => {
        await this.stopForSignal();
      });
      await this.startService(signal);
      signal.throwIfAborted();
      assert.equal(this.closed, false, "Scenario stopped before app startup");
      await this.startAppProcess(signal);
    });
  }

  private async startAppProcess(signal: AbortSignal) {
    assert.equal(this.appChild, null);
    const offset = this.appLog.length;
    const child = spawn(process.execPath, ["--import", "tsx", "--import",
      pathToFileURL(path.join(this.project, ".workbench/isolated-shutdown.mjs")).href, "app/server/index.ts"], {
      ...createSpawnOptions(this.project, { ...this.environment(path.dirname(this.project)), TSX_TSCONFIG_PATH: path.join(this.project, "app/tsconfig.json") }, true),
      windowsVerbatimArguments: false, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    const collect = ({ chunk, stream }: { chunk: Buffer; stream: "stderr" | "stdout" }) => {
      const text = chunk.toString();
      this.appLog += text;
      this.appendProcessLog("app.log", text);
      this.processEvent?.({ kind: "output", source: "app", stream, text });
    };
    const owned = new IsolatedWorkbenchProcess("app", child, {
      onOutput: collect,
      onChange: () => { for (const observer of this.observers) observer(); },
    });
    this.appChild = owned;
    this.markPhase("waiting for app listener");
    await this.until(() => {
      const output = this.appLog.slice(offset);
      owned.assertRunning();
      const failure = output.indexOf("failed to start:");
      if (failure >= 0) {
        throw new Error(`Isolated app failed to start\n${output.slice(failure).split(/\r?\n/u).slice(0, 12).join("\n")}`);
      }
      const match = output.match(/listening at (http:\/\/[^\s)]+)/u);
      if (!match) return false;
      this.appAddress = match[1];
      return true;
    }, signal);
  }

  async request<T = unknown>(method: string, params: unknown = {}, fields: object = {}, signal = this.signal): Promise<T> {
    if (this.closed || !this.workspaceClient || !this.attachedId) throw new Error("Isolated app workspace is not connected");
    signal.throwIfAborted();
    assert.equal(Object.keys(fields).length, 0, "Scenarios use semantic app operations, not daemon envelope fields");
    assert.ok(params && typeof params === "object" && !Array.isArray(params));
    const route = workspaceCommandRoutes[method as WorkspaceCommandMethod];
    const projectId = "projectId" in params && typeof params.projectId === "string" ? params.projectId : null;
    const scope = route === "folder"
      ? { kind: "folder" as const, location: { daemonId: this.attachedId, projectId: ProjectIdSchema.parse(projectId) } }
      : { kind: "installation" as const, daemonId: this.attachedId };
    return this.withSignal(this.workspaceClient.request<T>(method, params, scope), signal);
  }

  async projectThreads(projectId: string, signal = this.signal) {
    const observation = this.workspace.observe({ kind: "projectThreads", projects: [{
      kind: "location", location: { daemonId: this.daemonId, projectId: ProjectIdSchema.parse(projectId) },
    }] });
    this.observations.add(observation);
    return (await this.withSignal(this.workspace.waitFor(observation), signal)).data;
  }

  /** One thread's located summary through the app's batched `threadSummaries` path, once it has resolved. */
  async threadSummary(threadId: string, signal = this.signal) {
    const reference = ThreadReferenceSchema.parse(threadId);
    const observation = this.workspace.observe({ kind: "threadSummaries", threadIds: [reference] });
    this.observations.add(observation);
    return (await this.withSignal(this.workspace.waitFor(observation), signal)).data[reference] ?? null;
  }

  async waitForProjects(rootPaths: readonly string[], signal = this.signal) {
    const observation = this.workspace.observe({ kind: "projects", daemonIds: [this.daemonId] });
    this.observations.add(observation);
    const read = () => {
      const data = observation.getSnapshot().value?.data;
      const locations = [
        ...data?.projects.flatMap(project => project.locations.flatMap(location =>
          location.daemonId === this.daemonId && location.project ? [location.project] : [])) ?? [],
        ...data?.observedProjects.flatMap(project => project.locations.flatMap(location =>
          location.location.daemonId === this.daemonId ? [location.project] : [])) ?? [],
      ];
      return { data, projects: [...new Map(locations.map(project => [project.id, project])).values()] };
    };
    await this.until(() => {
      const { data, projects } = read();
      const catalogue = data?.catalogues.find(source => source.daemonId === this.daemonId);
      if (catalogue?.phase === "failed") throw new Error(catalogue.failure ?? "Isolated catalogue failed.");
      return catalogue?.phase === "current" && rootPaths.every(rootPath => projects.some(project =>
        path.resolve(project.rootPath).toLowerCase() === path.resolve(rootPath).toLowerCase()));
    }, signal);
    return read().projects;
  }

  async launchDraft(projectId: string, selection: WorkbenchComposerProfileTargetSelection, prompt: string) {
    await this.until(() => !!this.presentation.snapshot().data?.locations.some(item =>
      item.target.daemonId === this.daemonId && item.target.projectId === projectId));
    const location = this.presentation.snapshot().data!.locations.find(item =>
      item.target.daemonId === this.daemonId && item.target.projectId === projectId)!;
    const id = DraftIdSchema.parse(randomUUID());
    await this.presentation.putDraft({
      id, logicalProjectId: location.logicalProjectId, target: location.target,
      selection, prompt, updatedAt: Date.now(),
    });
    const draft = this.presentation.draft(id);
    assert.ok(draft?.phase === "unsent", "The app must persist the draft before launch");
    return (await this.workspace.launchDraft(id, draft.revision, { workflowIds: [] })).threadId;
  }

  /**
   * Retained process logs carry an arrival time per line, so a slow start shows which phase owned its time without
   * the processes timing themselves. Chunks may split lines; only a line's first chunk is stamped.
   */
  private appendProcessLog(file: "app.log" | "daemon.log" | "service.log", text: string) {
    const atLineStart = this.processLogLineStarts.get(file) ?? true;
    const stamp = `${new Date().toISOString()} `;
    const stamped = (atLineStart ? stamp : "") + text.replace(/\n(?!$)/gu, `\n${stamp}`);
    this.processLogLineStarts.set(file, text.endsWith("\n"));
    appendFileSync(path.join(this.root, file), stamped);
  }

  markPhase(label: string) {
    const message = `[scenario] ${label}`;
    console.log(message);
    appendFileSync(path.join(this.root, "scenario.log"), `${new Date().toISOString()} ${message}\n`);
  }

  async phase<T>(label: string, operation: (signal: AbortSignal) => Promise<T>, timeoutMs = 90_000): Promise<T> {
    this.signal.throwIfAborted();
    this.markPhase(`begin ${label}`);
    const startedAt = performance.now();
    const controller = new AbortController();
    // Readiness is a scenario assertion with one budget for the whole phase.
    // Substeps share it rather than restarting a deadline for each awaited call.
    const timer = this.readinessSignal ? null : setTimeout(() => {
      controller.abort(new Error(`${label} did not complete within ${timeoutMs}ms`));
    }, timeoutMs);
    const deadline = this.readinessSignal?.() ?? controller.signal;
    const signal = AbortSignal.any([this.signal, deadline]);
    try {
      signal.throwIfAborted();
      const result = await this.withSignal(operation(signal), signal);
      signal.throwIfAborted();
      this.markPhase(`complete ${label} in ${((performance.now() - startedAt) / 1_000).toFixed(1)}s`);
      return result;
    } catch (error) {
      if (signal.aborted) this.cancellation.abort(signal.reason);
      // The innermost phase already attached process evidence; outer phases must not print it again.
      if (error instanceof ScenarioPhaseError) throw error;
      const evidence = [this.child, this.serviceChild, this.appChild]
        .filter(process => process !== null).map(process => process.evidence).join("\n\n");
      // The cause prints the underlying failure once; full process logs are retained with the scenario diagnostics.
      throw new ScenarioPhaseError(`Scenario phase failed: ${label}\n\n${evidence}`, { cause: error });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async withSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  }

  until(predicate: () => boolean, signal = this.signal) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        this.observers.delete(check);
        signal.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      const check = () => { try { if (predicate()) finish(); } catch (error) { finish(error); } };
      const abort = () => finish(signal.reason);
      this.observers.add(check);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort(); else check();
    });
  }

  async waitForFact<T>(
    read: () => Promise<T>,
    ready: (value: T) => boolean,
    signal = this.signal,
    wakeOn: (event: Message) => boolean = event =>
      ["questionnaire/requested", "questionnaire/resolved", "turn/completed", "item/completed", "item/started"]
        .includes(event.method ?? "")
      || event.method === workbenchTranscriptNotifications.streamed.method
      || event.method === "workspace/delta",
  ): Promise<T> {
    for (;;) {
      const offset = this.events.length;
      const value = await read();
      if (ready(value)) return value;
      await this.until(() => this.events.slice(offset).some(wakeOn), signal);
    }
  }

  async stop() {
    return await this.stopOwnedProcesses(this.signal.aborted);
  }

  private async stopForSignal() {
    this.cancellation.abort(new Error("Scenario process interrupted"));
    await this.stopOwnedProcesses(true);
  }

  private async stopOwnedProcesses(force: boolean) {
    this.closed = true;
    this.transcriptClient?.dispose();
    this.transcriptClient = null;
    for (const observation of this.observations) observation.release();
    this.observations.clear();
    this.presentationClient?.dispose();
    this.presentationClient = null;
    this.workspaceClient?.dispose();
    this.workspaceClient = null;
    this.attachedId = null;
    this.client?.dispose();
    this.client = null;
    const children = { app: this.appChild, daemon: this.child };
    const results = await stopIsolatedWorkbenchProcesses({
      app: this.appChild, daemon: this.child, host: this.serviceChild,
    }, force);
    if (this.child?.exited || this.child?.pid === undefined) this.child = null;
    if (this.appChild?.exited || this.appChild?.pid === undefined) {
      this.appChild = null;
      this.appAddress = null;
    }
    if (this.serviceChild?.exited || this.serviceChild?.pid === undefined) this.serviceChild = null;
    if (!this.child && !this.appChild && !this.serviceChild) {
      this.releaseSignalCleanup?.();
      this.releaseSignalCleanup = null;
    }
    const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    try {
      await WorkbenchTestProcessResources.retireService(path.join(
        this.dataRootPath, "daemon/providers/opencode/state/opencode/service.json",
      ));
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "Isolated process cleanup failed");
    return { app: children.app?.exitCode, daemon: children.daemon?.exitCode };
  }

  async close(options: { preserveDiagnostics?: boolean } = {}) {
    const failures: unknown[] = [];
    try {
      await this.stop();
    } catch (error) {
      failures.push(error);
    }
    let diagnosticsPath: string | null = null;
    let diagnosticsFailed = false;
    if (options.preserveDiagnostics || failures.length) {
      try {
        diagnosticsPath = await WorkbenchTestProcessResources.retainScenarioDiagnostics(this.root);
        // agy writes its own log per thread; the daemon log only sees what reached ACP.
        await fs.cp(
          path.join(this.dataRootPath, "daemon/providers/antigravity/logs"), path.join(diagnosticsPath, "antigravity-logs"), { recursive: true },
        ).catch((error: unknown) => { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; });
        console.error(`Scenario diagnostics retained: ${diagnosticsPath}`);
      } catch (error) {
        diagnosticsFailed = true;
        failures.push(error);
      }
    }
    const liveProcesses = [this.child, this.appChild, this.serviceChild].filter(process => process !== null);
    try {
      if (liveProcesses.length || diagnosticsFailed) await removeIsolatedWorkbenchIdentity(this.fixtures, this.root, this.codexIdentity);
      else await removeIsolatedWorkbenchWorkspace(this.fixtures, this.root, this.codexIdentity);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures,
      `Scenario cleanup failed; diagnostics: ${diagnosticsPath ?? "none"}`
      + (liveProcesses.length || diagnosticsFailed ? `; retained workspace: ${this.root}; owned PIDs: ${liveProcesses.map(process => process.pid).join(", ")}` : ""));
    return diagnosticsPath;
  }

  static async command(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal });
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    const [code] = await once(child, "exit", { signal });
    assert.equal(code, 0, output);
    return output;
  }
}
