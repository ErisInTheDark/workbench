/*
 * Exports:
 * - DxlintBuild: one dxlint binary and the identity a rebuild or upgrade changes.
 * - dxlintCandidates: where a project's dxlint may lie, in the order the VS Code extension looks.
 * - findDxlintBuild: the first candidate that exists.
 * - findDxlintLibrary: the rule library (`std/`, `rules/`) a binary runs with.
 * - copyDxlintBuild: the copy a session runs, so installs and rebuilds can always replace the original.
 */
import fs from "node:fs/promises";
import path from "node:path";

export interface DxlintBuild {
  path: string;
  mtimeMs: number;
  size: number;
  key: string;
}

const PACKAGE = path.join("node_modules", "@inthedark", "dxlint");

function binaryName(platform: NodeJS.Platform, arch: string) {
  return `dxlint-${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
}

/** The project's `@inthedark/dxlint` as node finds it (its node_modules or one above, pnpm links too), then dxlint's own checkout. */
export function dxlintCandidates(roots: readonly string[], platform: NodeJS.Platform = process.platform, arch: string = process.arch) {
  const binary = binaryName(platform, arch);
  return roots.flatMap(root => {
    const found: string[] = [];
    for (let dir = root; ; dir = path.dirname(dir)) {
      found.push(path.join(dir, PACKAGE, "bin", binary));
      if (path.dirname(dir) === dir) break;
    }
    return [...found, path.join(root, "package", "bin", binary)];
  });
}

async function statBuild(file: string): Promise<DxlintBuild | null> {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() ? { path: file, mtimeMs: stat.mtimeMs, size: stat.size, key: `${file}|${stat.mtimeMs}|${stat.size}` } : null;
  } catch {
    return null;
  }
}

export async function findDxlintBuild(candidates: readonly string[]) {
  for (const candidate of candidates) {
    const build = await statBuild(candidate);
    if (build) return build;
  }
  return null;
}

async function isDirectory(dir: string) {
  return (await fs.stat(dir).catch(() => null))?.isDirectory() ?? false;
}

/** The nearest directory above the binary's real location holding both, as the binary itself would find. */
export async function findDxlintLibrary(binary: string) {
  for (let dir = path.dirname(await fs.realpath(binary)); ; dir = path.dirname(dir)) {
    if (await isDirectory(path.join(dir, "std")) && await isDirectory(path.join(dir, "rules"))) return dir;
    if (path.dirname(dir) === dir) throw new Error(`dxlint has no std/ and rules/ above ${binary}.`);
  }
}

/** A running exe is locked on Windows: copies are named by build identity, and older ones go while nothing runs them. */
export async function copyDxlintBuild(build: DxlintBuild, directory: string) {
  const extension = path.extname(build.path);
  const name = `dxlint-${Math.trunc(build.mtimeMs)}-${build.size}${extension}`;
  const copy = path.join(directory, name);
  await fs.mkdir(directory, { recursive: true });
  for (const old of await fs.readdir(directory)) {
    if (old !== name) await fs.rm(path.join(directory, old), { force: true }).catch(() => undefined);
  }
  if (!await statBuild(copy)) {
    const partial = `${copy}.partial`;
    await fs.copyFile(build.path, partial);
    await fs.rename(partial, copy);
  }
  return copy;
}
