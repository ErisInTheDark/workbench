/*
 * Exports:
 * - decodeTextBytes: a file's bytes as UTF-8 text, or null when they are not text (a NUL byte, or invalid UTF-8).
 * - LineEnding: the line break a text file is written with.
 * - toLf: text with every CRLF line break turned into LF, the only line break the app works with.
 * - lineEndingOf: the line ending most of a text's line breaks use; LF when it has none.
 * - withLineEnding: LF text written with the given line ending.
 */

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type LineEnding = "lf" | "crlf";

export function decodeTextBytes(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function toLf(text: string) {
  return text.replace(/\r\n/gu, "\n");
}

export function lineEndingOf(text: string): LineEnding {
  const breaks = text.split("\n").length - 1;
  const crlf = text.split("\r\n").length - 1;
  return crlf * 2 > breaks ? "crlf" : "lf";
}

export function withLineEnding(text: string, ending: LineEnding) {
  return ending === "crlf" ? text.replace(/\n/gu, "\r\n") : text;
}
