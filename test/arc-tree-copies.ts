/*
 * Exports:
 * - ArcTreeCopyView/readArcTreeCopyView: the runner's arc tree as source copies need it: paths to skip, and held bytes to lay over the copy.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { ARC_TREE_MANIFEST_ENV, arcTreePathKey, readArcTreeManifest } from "../package/arc-tree-manifest.mjs";

export interface ArcTreeCopyView {
  /** The caller's arc tree has no file here, though another thread's live one stands on disk; copies skip it. */
  lacks(file: string): boolean;
  /** Give a copy of `source` the held paths' bytes the caller's baseline has; `copied` limits it to source-relative paths the copy took. */
  overlay(input: { copied?: (relative: string) => boolean; destination: string; source: string }): Promise<void>;
}

/**
 * Scenarios copy source from disk, where other threads' live edits sit; the runner's arc tree manifest names those held paths
 * with the bytes the caller's baseline has, or null where it has none. Paths whose disk bytes already matched travel only as
 * digests, so the plain copy is right for them. Null outside an arc tree run, where the copy stays as it is.
 */
export function readArcTreeCopyView(manifest = process.env[ARC_TREE_MANIFEST_ENV]): ArcTreeCopyView | null {
  if (!manifest) return null;
  const { held } = readArcTreeManifest(manifest);
  return {
    lacks: file => held.get(arcTreePathKey(file)) === null,
    async overlay({ copied = () => true, destination, source }) {
      const root = arcTreePathKey(source);
      for (const [key, contents] of held) {
        const relative = path.relative(root, key);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !copied(relative)) continue;
        const target = path.join(destination, relative);
        if (contents === null) {
          await fs.rm(target, { force: true });
          continue;
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, contents);
      }
    },
  };
}
