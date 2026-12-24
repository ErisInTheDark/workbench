/*
 * Exports:
 * - NativeSidecarArtifact: describes one committed Go sidecar's source directory, executable name and manifest protocol.
 * - nativeSidecarSourceFile: whether a file name in a sidecar's source directory counts toward its source hash.
 * - nativeSidecarSourceHash: fingerprint production Go sources and module identities in one directory.
 * - nativeSidecarStale: whether the current platform's published executable predates the sidecar's sources.
 * - NativeSidecarVerifyOptions: optional source-drift tolerance for sidecars that must keep serving their published image.
 * - verifyNativeSidecarArtifact: return the verified current-platform executable path, staged when a stager is supplied, or throw a bounded rebuild message.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "workbench-shared/schema";
import type { NativeArtifactStager } from "../process/NativeArtifactStage.ts";

export interface NativeSidecarArtifact {
  /** Lowercase noun used in messages, such as "network". */
  label: string;
  /** Package script that republishes the artifact, such as "build:network". */
  buildScript: string;
  /** Repository-relative Go package directory holding `bin/manifest.json`. */
  source: string;
  /** Executable base name without platform extension. */
  executable: string;
  /** Protocol number recorded in the artifact manifest. */
  protocol: number;
}

export interface NativeSidecarVerifyOptions {
  /** Receives the rebuild message instead of a throw when sources changed after the image was published. */
  onSourceDrift?: (message: string) => void;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const artifactSchema = z.object({ file: z.string(), sha256: digest, sourceHash: digest }).strict();

export function nativeSidecarSourceFile(name: string) {
  return name === "go.mod" || name === "go.sum" || (name.endsWith(".go") && !name.endsWith("_test.go"));
}

export async function nativeSidecarSourceHash(directory: string): Promise<string> {
  const names = (await fs.readdir(directory)).filter(nativeSidecarSourceFile).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(name).update("\0");
    hash.update((await fs.readFile(path.join(directory, name), "utf8")).replaceAll("\r\n", "\n"));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function hostPlatform() {
  if (process.arch !== "x64" || (process.platform !== "win32" && process.platform !== "linux")) return null;
  return process.platform === "win32" ? "windows-x64" as const : "linux-x64" as const;
}

async function publishedArtifact(root: string, sidecar: NativeSidecarArtifact) {
  const { label, buildScript } = sidecar;
  const platform = hostPlatform();
  if (!platform) throw new Error(`A bundled ${label} executable is not available for this host platform.`);
  const manifestSchema = z.object({
    protocol: z.literal(sidecar.protocol),
    artifacts: z.object({ "windows-x64": artifactSchema.optional(), "linux-x64": artifactSchema.optional() }).strict(),
  }).strict();
  const source = path.join(root, sidecar.source);
  let manifest: z.infer<typeof manifestSchema>;
  try {
    manifest = manifestSchema.parse(JSON.parse(await fs.readFile(path.join(source, "bin/manifest.json"), "utf8")));
  } catch {
    throw new Error(`The bundled ${label} manifest is missing or invalid. Run pnpm ${buildScript} from the Workbench repository.`);
  }
  const name = process.platform === "win32" ? `${sidecar.executable}.exe` : sidecar.executable;
  const artifact = manifest.artifacts[platform];
  if (!artifact || artifact.file !== `${platform}/${name}`) {
    throw new Error(`The ${label} executable for this host has not been published. Run pnpm ${buildScript} from the Workbench repository.`);
  }
  return { artifact, executable: path.join(source, "bin", platform, name), source };
}

/** True when this platform's published executable is missing or older than the sidecar's sources; a rebuild fixes both. */
export async function nativeSidecarStale(root: string, sidecar: NativeSidecarArtifact): Promise<boolean> {
  if (!hostPlatform()) return false;
  try {
    const { artifact, source } = await publishedArtifact(root, sidecar);
    return await nativeSidecarSourceHash(source) !== artifact.sourceHash;
  } catch {
    return true;
  }
}

export async function verifyNativeSidecarArtifact(
  root: string, sidecar: NativeSidecarArtifact, stage?: NativeArtifactStager, { onSourceDrift }: NativeSidecarVerifyOptions = {},
): Promise<string> {
  const { label, buildScript } = sidecar;
  const { artifact, executable, source } = await publishedArtifact(root, sidecar);
  const bytes = await fs.readFile(executable);
  if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error(`The ${label} executable does not match its manifest.`);
  if (await nativeSidecarSourceHash(source) !== artifact.sourceHash) {
    const message = `${label[0]!.toUpperCase()}${label.slice(1)} sources changed; rebuild the bundled executable with pnpm ${buildScript}.`;
    if (!onSourceDrift) throw new Error(message);
    onSourceDrift(message);
  }
  return stage ? await stage.stage({ label, executable }) : executable;
}
