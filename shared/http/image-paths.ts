/*
 * Exports:
 * - imageMimeTypeForPath: the raster image Content-Type a file path's extension names, or null for any other file.
 */

const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/** SVG is deliberately absent: served from a Workbench origin it could run script. */
export function imageMimeTypeForPath(filePath: string): string | null {
  const extension = /\.([a-z0-9]+)$/iu.exec(filePath)?.[1]?.toLowerCase();
  return extension ? IMAGE_MIME_TYPES[extension] ?? null : null;
}
