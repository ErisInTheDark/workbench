/*
 * Exports:
 * - locateProjectFile: the one project file whose name, size, modified time and end-slice hashes match a dropped file's fingerprint.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { PROJECT_FILE_FINGERPRINT_SLICE_BYTES, type WorkbenchProjectFileFingerprint } from "workbench-shared/workbench/daemon/requests/project-requests";
import { resolveProjectFilePath, type ResolvedProject } from "../lib/project";

async function sliceSha256(handle: fs.FileHandle, start: number, length: number) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return createHash("sha256").update(buffer.subarray(0, read)).digest("hex");
}

async function matches(absolutePath: string, fingerprint: WorkbenchProjectFileFingerprint) {
  const stats = await fs.stat(absolutePath).catch(() => null);
  if (!stats?.isFile() || stats.size !== fingerprint.bytes || Math.trunc(stats.mtimeMs) !== fingerprint.modifiedAtMs) return false;
  const handle = await fs.open(absolutePath, "r");
  try {
    const length = Math.min(PROJECT_FILE_FINGERPRINT_SLICE_BYTES, stats.size);
    return await sliceSha256(handle, 0, length) === fingerprint.headSha256
      && await sliceSha256(handle, stats.size - length, length) === fingerprint.tailSha256;
  } finally {
    await handle.close();
  }
}

/** Ambiguous copies return null too: pointing the agent at the wrong one is worse than uploading. */
export async function locateProjectFile(
  project: ResolvedProject, projectPaths: readonly string[], fingerprint: WorkbenchProjectFileFingerprint,
): Promise<string | null> {
  let found: string | null = null;
  for (const projectPath of projectPaths) {
    if (projectPath.slice(projectPath.lastIndexOf("/") + 1) !== fingerprint.name) continue;
    const { absolutePath } = resolveProjectFilePath(project, projectPath);
    if (!await matches(absolutePath, fingerprint)) continue;
    if (found) return null;
    found = absolutePath;
  }
  return found;
}
