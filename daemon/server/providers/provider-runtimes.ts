/*
 * Exports:
 * - ProviderRuntimeTarget/currentProviderRuntimeTarget: platform, arch and libc a runtime package must match.
 * - ProviderRuntimeArchiveAsset: one platform's pinned download with its sha256.
 * - ProviderRuntimePin: npm package or archive release version plus the executable version it reports.
 * - locateDependencyManifest: real path of a dependency's installed manifest, read past Node's resolution cache.
 * - ProviderRuntimePins/captureProviderRuntimePins: each provider's pin, read once when the daemon process starts.
 * - preloadProviderRuntimeClients: load lazily imported provider clients alongside their captured pins.
 * - ProviderRuntimeSource/ProviderRuntimeDefinition/providerRuntimeDefinitions: per-provider npm platform packages or pinned archive downloads.
 * - providerRuntimeSupports: whether a definition has a build for a target.
 * - InstalledProviderRuntime: committed `installed.json` marker of one runtime version.
 * - ProviderRuntimeDirectory: data-root runtime directory key; Codex shares the layout but is staged from the checkout.
 * - providerRuntimeRoot/providerRuntimeVersionRoot/readInstalledProviderRuntime: data-root layout and marker reads.
 * - PROVIDER_RUNTIME_STAGING_PREFIX/commitProviderRuntime/removeOtherProviderRuntimeVersions: verified staging commits and sweeps.
 * - probeExecutableVersion: what an executable prints for `--version`.
 * - ProviderRuntimeMissingError: ENOENT-coded failure pointing users at the Settings install action.
 * - resolveProviderRuntime: absolute executable and version of the runtime for a captured pin, or ProviderRuntimeMissingError.
 */
import { execFile } from "node:child_process";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ProviderRuntimeKeySchema, type ProviderRuntimeKey } from "workbench-shared/workbench/provider/provider-runtime";
import { commitStagedDirectory } from "../lib/managed-npm-install";

const run = promisify(execFile);

export interface ProviderRuntimeTarget {
  platform: NodeJS.Platform;
  arch: string;
  musl: boolean;
}

/** One platform's pinned download: a bare executable or a gzipped tarball holding it. */
export interface ProviderRuntimeArchiveAsset {
  url: string;
  sha256: string;
  format: "tar.gz" | "executable";
  /** Executable path inside the unpacked archive, or the bare executable's file name. */
  executable: string;
}

export interface ProviderRuntimePin {
  /** Version of the npm package or archive release to install; names its directory under the data root. */
  packageVersion: string;
  /** Version the executable reports and Workbench shows. */
  version: string;
  /** Archive pins only: downloads keyed `<platform>-<arch>`. */
  assets?: Readonly<Record<string, ProviderRuntimeArchiveAsset>>;
}

/**
 * Pins as this daemon process loaded them. A checkout dependency install must not move them before a restart,
 * since the in-memory SDK and client stay at the versions loaded at boot. A read rethrows a failed capture.
 */
export type ProviderRuntimePins = Record<ProviderRuntimeKey, () => ProviderRuntimePin>;

export type ProviderRuntimeSource =
  | {
    kind: "npm";
    /** Candidate platform packages in preference order; empty when the target is unsupported. */
    packages: (target: ProviderRuntimeTarget) => string[];
    /** Executable path inside the installed package directory. */
    executable: (target: ProviderRuntimeTarget) => string;
  }
  | {
    kind: "archive";
    /** The pinned download for the target; null when it is unsupported. */
    asset: (target: ProviderRuntimeTarget, pin: ProviderRuntimePin) => ProviderRuntimeArchiveAsset | null;
  };

export interface ProviderRuntimeDefinition {
  label: string;
  source: ProviderRuntimeSource;
}

/** Whether the definition has a build for the target under the pin. */
export function providerRuntimeSupports(definition: ProviderRuntimeDefinition, target: ProviderRuntimeTarget, pin: ProviderRuntimePin) {
  return definition.source.kind === "npm" ? definition.source.packages(target).length > 0 : definition.source.asset(target, pin) !== null;
}

export interface InstalledProviderRuntime {
  packageName: string;
  packageVersion: string;
  version: string;
  /** Executable path relative to the runtime version directory. */
  executable: string;
}

export type ProviderRuntimeDirectory = ProviderRuntimeKey | "codex";

const MARKER = "installed.json";
export const PROVIDER_RUNTIME_STAGING_PREFIX = ".staging-";

export function currentProviderRuntimeTarget(): ProviderRuntimeTarget {
  const header = process.platform === "linux"
    ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
    : undefined;
  return { platform: process.platform, arch: process.arch, musl: process.platform === "linux" && !header?.glibcVersionRuntime };
}

/**
 * The real path of a dependency's installed manifest, or null when it is not installed. Found by location: some packages do
 * not export `package.json`, and Node's resolution cache would keep answering with a version an install has since replaced.
 */
export function locateDependencyManifest(name: string) {
  for (const directory of require.resolve.paths(name) ?? []) {
    const manifest = path.join(directory, name, "package.json");
    if (existsSync(manifest)) return realpathSync(manifest);
  }
  return null;
}

function readDependencyManifest(name: string): Record<string, unknown> {
  const manifest = locateDependencyManifest(name);
  if (!manifest) throw new Error(`Workbench's pinned ${name} dependency is not installed.`);
  return JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
}

function manifestString(manifest: Record<string, unknown>, key: string, name: string) {
  const value = manifest[key];
  if (typeof value !== "string" || !value) throw new Error(`${name} has no ${key} in its package manifest.`);
  return value;
}

const pinSources: Record<ProviderRuntimeKey, () => ProviderRuntimePin> = {
  claude: () => {
    const name = "@anthropic-ai/claude-agent-sdk";
    const manifest = readDependencyManifest(name);
    // The SDK's platform packages share its version and carry the Claude Code build it was released with.
    return { packageVersion: manifestString(manifest, "version", name), version: manifestString(manifest, "claudeCodeVersion", name) };
  },
  opencode: () => {
    const name = "@opencode/client";
    // The client and CLI release in lockstep; the service rejects a mismatched server version.
    const version = manifestString(readDependencyManifest(name), "version", name);
    return { packageVersion: version, version };
  },
  // Google's own per-platform builds, as the ACP registry lists them, checked in so the checkout pins them.
  antigravity: () => {
    const pin = JSON.parse(readFileSync(path.join(__dirname, "antigravity", "antigravity-runtime-pin.json"), "utf8")) as {
      version: string; assets: Record<string, ProviderRuntimeArchiveAsset>;
    };
    return { packageVersion: pin.version, version: pin.version, assets: pin.assets };
  },
};

export function captureProviderRuntimePins(): ProviderRuntimePins {
  const captured = (read: () => ProviderRuntimePin): (() => ProviderRuntimePin) => {
    try {
      const pin = read();
      return () => pin;
    } catch (error) {
      return () => { throw error; };
    }
  };
  return Object.fromEntries(ProviderRuntimeKeySchema.options.map(key => [key, captured(pinSources[key])])) as ProviderRuntimePins;
}

/**
 * Loads provider clients that consumers import lazily. Node keeps a package's first resolution for the process,
 * so a checkout install cannot later hand them a client newer than the captured pin.
 */
export async function preloadProviderRuntimeClients() {
  await Promise.all([import("@opencode/client"), import("@opencode/client/service")]);
}

export const providerRuntimeDefinitions: Record<ProviderRuntimeKey, ProviderRuntimeDefinition> = {
  claude: {
    label: "Claude Code",
    source: {
      kind: "npm",
      packages: ({ platform, arch, musl }) => {
        if (!["x64", "arm64"].includes(arch) || !["win32", "linux", "darwin"].includes(platform)) return [];
        return [`@anthropic-ai/claude-agent-sdk-${platform}-${arch}${platform === "linux" && musl ? "-musl" : ""}`];
      },
      executable: ({ platform }) => platform === "win32" ? "claude.exe" : "claude",
    },
  },
  opencode: {
    label: "OpenCode",
    source: {
      kind: "npm",
      packages: ({ platform, arch, musl }) => {
        const os = ({ win32: "windows", linux: "linux", darwin: "darwin" } as Partial<Record<NodeJS.Platform, string>>)[platform];
        if (!os || !["x64", "arm64"].includes(arch)) return [];
        const base = `@opencode/cli-${os}-${arch}`;
        const libc = platform === "linux" && musl ? "-musl" : "";
        // x64 builds need AVX2; baseline builds are the fallback when the primary fails to run.
        return arch === "x64" ? [`${base}${libc}`, `${base}-baseline${libc}`] : [`${base}${libc}`];
      },
      executable: ({ platform }) => path.join("bin", platform === "win32" ? "opencode.exe" : "opencode"),
    },
  },
  antigravity: {
    label: "Antigravity",
    source: {
      kind: "archive",
      asset: ({ platform, arch }, pin) => pin.assets?.[`${platform}-${arch}`] ?? null,
    },
  },
};

export function providerRuntimeRoot(dataRoot: string, key: ProviderRuntimeDirectory) {
  return path.join(dataRoot, "daemon", "providers", key, "runtime");
}

export function providerRuntimeVersionRoot(dataRoot: string, key: ProviderRuntimeDirectory, packageVersion: string) {
  return path.join(providerRuntimeRoot(dataRoot, key), packageVersion);
}

/** The committed runtime under one version directory, or null when absent or incomplete. */
export function readInstalledProviderRuntime(versionRoot: string): InstalledProviderRuntime | null {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path.join(versionRoot, MARKER), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const marker = parsed as Partial<InstalledProviderRuntime> | null;
  if (!marker || typeof marker.packageName !== "string" || typeof marker.packageVersion !== "string"
    || typeof marker.version !== "string" || typeof marker.executable !== "string") {
    throw new Error(`Provider runtime marker at ${versionRoot} is malformed.`);
  }
  if (!existsSync(path.join(versionRoot, marker.executable))) return null;
  return marker as InstalledProviderRuntime;
}

export async function probeExecutableVersion(executable: string, signal?: AbortSignal) {
  const { stdout } = await run(executable, ["--version"], { signal, windowsHide: true });
  return stdout.trim();
}

/** Marks a verified staging directory and renames it over the version directory, so readers only ever see a committed runtime. */
export async function commitProviderRuntime(staging: string, versionRoot: string, marker: InstalledProviderRuntime, signal?: AbortSignal) {
  await writeFile(path.join(staging, MARKER), `${JSON.stringify(marker, null, 2)}\n`);
  await commitStagedDirectory(staging, versionRoot, signal);
}

/** A running executable can hold an old version on Windows; the next commit sweeps it. */
export async function removeOtherProviderRuntimeVersions(root: string, keep: string, log: ProcessLogPort) {
  for (const entry of readdirSync(root).filter(name => name !== keep)) {
    await rm(path.join(root, entry), { recursive: true, force: true }).catch((error: unknown) => {
      log({ source: "PROVIDER", subject: `old runtime ${path.join(root, entry)} removal`, status: "deferred", detail: "next commit retries", error });
    });
  }
}

export class ProviderRuntimeMissingError extends Error {
  readonly code = "ENOENT";

  constructor(label: string, version: string) {
    super(`${label} ${version} isn't installed on this daemon. Install it in Settings › Agents › Providers.`);
    this.name = "ProviderRuntimeMissingError";
  }
}

export function resolveProviderRuntime(dataRoot: string, key: ProviderRuntimeKey, pin: ProviderRuntimePin) {
  const versionRoot = providerRuntimeVersionRoot(dataRoot, key, pin.packageVersion);
  const installed = readInstalledProviderRuntime(versionRoot);
  if (!installed) throw new ProviderRuntimeMissingError(providerRuntimeDefinitions[key].label, pin.version);
  return { executable: path.join(versionRoot, installed.executable), version: installed.version };
}
