/*
 * Exports:
 * - ProviderRuntimeControllerOptions: data root and captured pins plus injectable target, npm, download, unpack and executable probe.
 * - default ProviderRuntimeController: own single-flight installs (npm packages, or sha256-checked pinned archives), status reads and
 *   pin auto-follow for Workbench-installed provider runtimes.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, readdirSync } from "node:fs";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { runBundledNpm } from "../lib/managed-npm-install";
import {
  ProviderRuntimeKeySchema,
  type ProviderRuntimeKey,
  type ProviderRuntimeStatus,
  type ProviderRuntimesSnapshot,
} from "workbench-shared/workbench/provider/provider-runtime";
import {
  PROVIDER_RUNTIME_STAGING_PREFIX,
  commitProviderRuntime,
  currentProviderRuntimeTarget,
  probeExecutableVersion,
  providerRuntimeDefinitions,
  providerRuntimeSupports,
  type ProviderRuntimeArchiveAsset,
  providerRuntimeRoot,
  providerRuntimeVersionRoot,
  readInstalledProviderRuntime,
  removeOtherProviderRuntimeVersions,
  type InstalledProviderRuntime,
  type ProviderRuntimeDefinition,
  type ProviderRuntimePins,
  type ProviderRuntimeTarget,
} from "./provider-runtimes";

const ERROR_LIMIT = 1500;

export interface ProviderRuntimeControllerOptions {
  dataRoot: string;
  /** Pins this daemon process loaded; installs and status never follow a newer checkout before a restart. */
  pins: ProviderRuntimePins;
  log: ProcessLogPort;
  definitions?: Record<ProviderRuntimeKey, ProviderRuntimeDefinition>;
  target?: ProviderRuntimeTarget;
  /** Runs npm with the given arguments; rejects with npm's failure. */
  runNpm?: (args: string[], signal: AbortSignal) => Promise<void>;
  /** Returns what the executable prints for `--version`. */
  probe?: (executable: string, signal: AbortSignal) => Promise<string>;
  /** Writes an archive runtime's download to `file`. */
  download?: (url: string, file: string, signal: AbortSignal) => Promise<void>;
  /** Unpacks a gzipped tarball into `directory`. */
  extract?: (archive: string, directory: string, signal: AbortSignal) => Promise<void>;
}

function bounded(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const detail = typeof stderr === "string" && stderr.trim() ? `${message}\n${stderr.trim().slice(-800)}` : message;
  return detail.slice(0, ERROR_LIMIT);
}

class VerifyFailure extends Error {}

export default class ProviderRuntimeController {
  private readonly flights = new Map<ProviderRuntimeKey, Promise<void>>();
  private readonly failures = new Map<ProviderRuntimeKey, string>();
  private readonly lifetime = new AbortController();
  private readonly definitions: Record<ProviderRuntimeKey, ProviderRuntimeDefinition>;
  private readonly target: ProviderRuntimeTarget;
  private readonly runNpm: NonNullable<ProviderRuntimeControllerOptions["runNpm"]>;
  private readonly probe: NonNullable<ProviderRuntimeControllerOptions["probe"]>;
  private readonly download: NonNullable<ProviderRuntimeControllerOptions["download"]>;
  private readonly extract: NonNullable<ProviderRuntimeControllerOptions["extract"]>;

  constructor(private readonly options: ProviderRuntimeControllerOptions) {
    this.definitions = options.definitions ?? providerRuntimeDefinitions;
    this.target = options.target ?? currentProviderRuntimeTarget();
    this.runNpm = options.runNpm ?? runBundledNpm;
    this.probe = options.probe ?? probeExecutableVersion;
    this.download = options.download ?? downloadFile;
    this.extract = options.extract ?? extractTarball;
  }

  /** Reinstalls runtimes the user already installed whose pin moved with a Workbench update. */
  start() {
    for (const key of ProviderRuntimeKeySchema.options) {
      const status = this.status(key);
      if (status.state === "missing" && status.installedVersion !== null) void this.begin(key);
    }
  }

  async read(): Promise<ProviderRuntimesSnapshot> {
    return { data: ProviderRuntimeKeySchema.options.map(key => this.status(key)) };
  }

  /** Starts or joins the provider's install and resolves with the snapshot once it settles. */
  async install(key: ProviderRuntimeKey): Promise<ProviderRuntimesSnapshot> {
    if (this.lifetime.signal.aborted) throw new Error("Provider runtimes are reloading.");
    const status = this.status(key);
    if (status.state === "installing") await this.flights.get(key);
    else if (status.state === "missing" || status.state === "failed") await this.begin(key);
    return await this.read();
  }

  async dispose() {
    this.lifetime.abort(new Error("Provider runtime installs were interrupted by a reload."));
    await Promise.allSettled(this.flights.values());
  }

  private status(key: ProviderRuntimeKey): ProviderRuntimeStatus {
    const definition = this.definitions[key];
    let version = "";
    try {
      const pin = this.options.pins[key]();
      version = pin.version;
      if (!providerRuntimeSupports(definition, this.target, pin)) {
        return { provider: key, version, installedVersion: null, state: "unsupported",
          error: `${definition.label} has no build for ${this.target.platform}-${this.target.arch}.` };
      }
      const current = readInstalledProviderRuntime(providerRuntimeVersionRoot(this.options.dataRoot, key, pin.packageVersion));
      if (this.flights.has(key)) return { provider: key, version, installedVersion: current?.version ?? this.stale(key, pin.packageVersion)?.version ?? null, state: "installing", error: null };
      if (current) return { provider: key, version, installedVersion: current.version, state: "ready", error: null };
      const failure = this.failures.get(key);
      const installedVersion = this.stale(key, pin.packageVersion)?.version ?? null;
      return failure ? { provider: key, version, installedVersion, state: "failed", error: failure }
        : { provider: key, version, installedVersion, state: "missing", error: null };
    } catch (error) {
      return { provider: key, version, installedVersion: null, state: "failed", error: bounded(error) };
    }
  }

  /** A committed runtime for a previous pin, if any. */
  private stale(key: ProviderRuntimeKey, packageVersion: string): InstalledProviderRuntime | null {
    const root = providerRuntimeRoot(this.options.dataRoot, key);
    if (!existsSync(root)) return null;
    for (const entry of readdirSync(root).filter(name => name !== packageVersion && !name.startsWith(PROVIDER_RUNTIME_STAGING_PREFIX)).sort().reverse()) {
      const installed = readInstalledProviderRuntime(path.join(root, entry));
      if (installed) return installed;
    }
    return null;
  }

  private begin(key: ProviderRuntimeKey) {
    const existing = this.flights.get(key);
    if (existing) return existing;
    this.failures.delete(key);
    const signal = this.lifetime.signal;
    const flight = this.perform(key, signal).catch((error: unknown) => {
      if (signal.aborted) return;
      const message = bounded(error);
      this.failures.set(key, message);
      this.options.log({ source: "PROVIDER", subject: `${this.definitions[key].label} runtime install`, status: "failed", error });
    }).finally(() => { this.flights.delete(key); });
    this.flights.set(key, flight);
    return flight;
  }

  private async perform(key: ProviderRuntimeKey, signal: AbortSignal) {
    const definition = this.definitions[key];
    const pin = this.options.pins[key]();
    const root = providerRuntimeRoot(this.options.dataRoot, key);
    const versionRoot = providerRuntimeVersionRoot(this.options.dataRoot, key, pin.packageVersion);
    await mkdir(root, { recursive: true });
    const commit = async (staging: string, marker: Omit<InstalledProviderRuntime, "packageVersion" | "version">) => {
      let reported: string;
      try { reported = await this.probe(path.join(staging, marker.executable), signal); }
      catch (error) {
        if (signal.aborted) throw error;
        throw new VerifyFailure(`${marker.packageName} failed to run: ${bounded(error)}`);
      }
      if (!reported.includes(pin.version)) {
        throw new VerifyFailure(`${marker.packageName} reported "${reported.slice(0, 120)}" instead of ${pin.version}.`);
      }
      await commitProviderRuntime(staging, versionRoot, { ...marker, packageVersion: pin.packageVersion, version: pin.version }, signal);
      await removeOtherProviderRuntimeVersions(root, pin.packageVersion, this.options.log);
    };
    const { source } = definition;
    const candidates = source.kind === "npm" ? source.packages(this.target).map(packageName => async (staging: string) => {
      await this.runNpm([
        "install", "--prefix", staging, "--no-save", "--no-package-lock", "--ignore-scripts", "--no-audit", "--no-fund",
        `${packageName}@${pin.packageVersion}`,
      ], signal);
      await commit(staging, { packageName, executable: path.join("node_modules", packageName, source.executable(this.target)) });
    }) : [source.asset(this.target, pin)].flatMap(asset => asset ? [async (staging: string) => {
      await this.unpack(asset, staging, definition.label, signal);
      await commit(staging, { packageName: path.posix.basename(new URL(asset.url).pathname), executable: asset.executable });
    }] : []);
    let verifyFailure: VerifyFailure | null = null;
    for (const install of candidates) {
      const staging = await mkdtemp(path.join(root, PROVIDER_RUNTIME_STAGING_PREFIX));
      try {
        signal.throwIfAborted();
        await install(staging);
        return;
      } catch (error) {
        await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch((cleanup: unknown) => {
          this.options.log({ source: "PROVIDER", subject: `runtime staging ${staging} removal`, status: "failed", error: cleanup });
        });
        if (!(error instanceof VerifyFailure)) throw error;
        verifyFailure = error;
      }
    }
    throw verifyFailure ?? new Error(`${definition.label} has no build for ${this.target.platform}-${this.target.arch}.`);
  }

  /** Download the pinned asset into staging, refuse it unless its sha256 matches the pin, and unpack it there. */
  private async unpack(asset: ProviderRuntimeArchiveAsset, staging: string, label: string, signal: AbortSignal) {
    const file = path.join(staging, asset.format === "executable" ? asset.executable : ".download.tar.gz");
    await this.download(asset.url, file, signal);
    const digest = createHash("sha256").update(await readFile(file)).digest("hex");
    if (digest !== asset.sha256.toLowerCase()) {
      throw new Error(`${label} download ${asset.url} has sha256 ${digest}, not the pinned ${asset.sha256}.`);
    }
    if (asset.format === "tar.gz") {
      await this.extract(file, staging, signal);
      await rm(file, { force: true });
    } else if (this.target.platform !== "win32") {
      await chmod(file, 0o755);
    }
  }
}

async function downloadFile(url: string, file: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`Download ${url} failed with HTTP ${response.status}.`);
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>), createWriteStream(file), { signal });
}

async function extractTarball(archive: string, directory: string, signal: AbortSignal) {
  await promisify(execFile)("tar", ["-xzf", archive, "-C", directory], { signal, windowsHide: true });
}
