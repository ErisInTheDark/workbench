/*
 * Exports:
 * - decodeTextBytes: a file's bytes as UTF-8 text, or null when they are not text (a NUL byte, or invalid UTF-8).
 */

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeTextBytes(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}
