/*
 * Exports:
 * - NETWORK_SIDECAR_ARTIFACT / RELAY_SIDECAR_ARTIFACT / REPO_SIDECAR_ARTIFACT / LAUNCHER_SIDECAR_ARTIFACT: committed Go sidecars.
 * - NATIVE_SIDECAR_ARTIFACTS: every committed Go sidecar, for checks that cover them all.
 * - nativeSidecarForSourcePath: the sidecar whose bundled executable a repository-relative path's change makes stale.
 */
import path from "node:path";
import { WORKBENCH_NETWORK_PROTOCOL } from "../http/workbench-network.ts";
import { nativeSidecarSourceFile, type NativeSidecarArtifact } from "./native-sidecar-artifact.ts";

export const NETWORK_SIDECAR_ARTIFACT: NativeSidecarArtifact = {
  label: "network", buildScript: "build:network", source: "shared/network/native",
  executable: "workbench-network", protocol: WORKBENCH_NETWORK_PROTOCOL,
};

export const RELAY_SIDECAR_ARTIFACT: NativeSidecarArtifact = {
  label: "relay", buildScript: "build:relay", source: "daemon/relay", executable: "workbench-relay", protocol: 1,
};

export const REPO_SIDECAR_ARTIFACT: NativeSidecarArtifact = {
  label: "repo", buildScript: "build:repo", source: "daemon/repo", executable: "workbench-repo", protocol: 1,
};

export const LAUNCHER_SIDECAR_ARTIFACT: NativeSidecarArtifact = {
  label: "launcher", buildScript: "build:launcher", source: "daemon/launcher", executable: "wb", protocol: 1,
};

export const NATIVE_SIDECAR_ARTIFACTS: readonly NativeSidecarArtifact[] = [
  NETWORK_SIDECAR_ARTIFACT, RELAY_SIDECAR_ARTIFACT, REPO_SIDECAR_ARTIFACT, LAUNCHER_SIDECAR_ARTIFACT,
];

export function nativeSidecarForSourcePath(sourcePath: string): NativeSidecarArtifact | null {
  const normalized = sourcePath.replace(/\\/gu, "/");
  const directory = path.posix.dirname(normalized);
  return nativeSidecarSourceFile(path.posix.basename(normalized))
    ? NATIVE_SIDECAR_ARTIFACTS.find(sidecar => sidecar.source === directory) ?? null
    : null;
}
