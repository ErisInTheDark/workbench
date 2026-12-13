/*
 * Exports:
 * - ComponentImageLoad/ComponentImageLoaders: load one image source's bytes, one loader per source kind.
 * - fetchComponentImages: image sources as data URLs, null for any that fail, are not png/jpeg/gif/webp by their bytes, or
 *   exceed the caps, so a browser drawing a component never loads them itself.
 * - inlineComponentImages: replace a tree's image sources with those data URLs, dropping the ones that are null.
 * - readProjectImageFile: an image file's bytes, only from inside the project's roots, symlinks included.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  inlineThreadComponentImages, listThreadComponentImageSources, threadComponentImageSourceKind,
  type ThreadComponentImageSourceKind, type ThreadComponentNode,
} from "workbench-shared/workbench/thread/thread-component-tree";
import { isPathInside } from "../lib/comparable-path";
import { resolveProjectFilePath, type ResolvedProject } from "../lib/project";

export type ComponentImageLoad = (source: string, maxBytes: number, signal?: AbortSignal) => Promise<Buffer>;
export type ComponentImageLoaders = Record<ThreadComponentImageSourceKind, ComponentImageLoad>;

const MAX_IMAGES = 32;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sniffImageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const gif = bytes.subarray(0, 6).toString("latin1");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export async function inlineComponentImages(
  tree: ThreadComponentNode, loaders: ComponentImageLoaders, signal?: AbortSignal,
): Promise<ThreadComponentNode> {
  return inlineThreadComponentImages(tree, await fetchComponentImages(listThreadComponentImageSources(tree), loaders, signal));
}

export async function fetchComponentImages(
  sources: readonly string[], loaders: ComponentImageLoaders, signal?: AbortSignal,
): Promise<Map<string, string | null>> {
  const fetched = await Promise.all(sources.slice(0, MAX_IMAGES).map(async source => {
    const kind = threadComponentImageSourceKind(source);
    if (!kind) return null;
    try {
      const bytes = await loaders[kind](source, MAX_IMAGE_BYTES, signal);
      const type = bytes.byteLength <= MAX_IMAGE_BYTES ? sniffImageType(bytes) : null;
      return type ? { source, type, bytes } : null;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }));
  const images = new Map<string, string | null>(sources.map(source => [source, null]));
  let total = 0;
  for (const image of fetched) {
    if (!image || total + image.bytes.byteLength > MAX_TOTAL_BYTES) continue;
    total += image.bytes.byteLength;
    images.set(image.source, `data:${image.type};base64,${image.bytes.toString("base64")}`);
  }
  return images;
}

/** `source` is absolute or project-relative (`root:path` in workspaces); it must stay inside a project root once resolved. */
export async function readProjectImageFile(
  project: ResolvedProject, source: string, maxBytes: number,
): Promise<Buffer> {
  const roots = [project.root, ...project.roots.map(root => root.root)];
  const file = path.isAbsolute(source) ? path.resolve(source) : resolveProjectFilePath(project, source).absolutePath;
  const outside = new Error("Component images must be files inside the thread's project.");
  // Checked before touching the disk, so a path elsewhere (a network share included) is never even opened.
  if (!roots.some(root => isPathInside(file, root))) throw outside;
  const real = await realpath(file);
  const realRoots = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  if (!realRoots.some(root => isPathInside(real, root))) throw outside;
  const stats = await stat(real);
  if (!stats.isFile()) throw new Error("Component image path is not a file.");
  if (stats.size > maxBytes) throw new Error("Component image is too big.");
  return await readFile(real);
}
