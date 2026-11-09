/*
 * Exports:
 * - ARC_HELD_FRAME_TYPE: the content type of a held-paths frame.
 * - encodeArcHeldFrame: a held-paths view as frame chunks: magic, header length, header map, then each file's bytes in map order.
 * - decodeArcHeldFrame: a frame's header and each mapped file's bytes as views of the frame, or an error for a broken frame.
 * The header is JSON (repositories, `files: [repositoryIndex, path, byteLength | -1 absent]` and any extra fields the
 * writer adds); bulk bytes never are.
 */

export const ARC_HELD_FRAME_TYPE = "application/vnd.workbench.arc-held";

const MAGIC = Buffer.from("WBHELD1\n");
const LENGTH_BYTES = 4;

export function encodeArcHeldFrame({ repositories, files, ...extra }) {
  const header = Buffer.from(JSON.stringify({
    ...extra,
    repositories,
    files: files.map(({ repository, path, contents }) => [repository, path, contents ? contents.length : -1]),
  }));
  const length = Buffer.alloc(LENGTH_BYTES);
  length.writeUInt32LE(header.length);
  return [MAGIC, length, header, ...files.flatMap(({ contents }) => contents?.length ? [contents] : [])];
}

export function decodeArcHeldFrame(frame) {
  const prefix = MAGIC.length + LENGTH_BYTES;
  if (frame.length < prefix || !frame.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("the held-paths frame lacks its magic");
  const headerEnd = prefix + frame.readUInt32LE(MAGIC.length);
  if (headerEnd > frame.length) throw new Error("the held-paths frame header is truncated");
  const header = JSON.parse(frame.toString("utf8", prefix, headerEnd));
  if (!header || typeof header !== "object" || !Array.isArray(header.files)) throw new Error("the held-paths frame header lacks its file map");
  let offset = headerEnd;
  const files = header.files.map((entry) => {
    const [repository, path, length] = Array.isArray(entry) ? entry : [];
    if (!Number.isInteger(length) || length < -1) throw new Error("the held-paths frame maps a file without a length");
    if (length === -1) return { repository, path, contents: null };
    if (offset + length > frame.length) throw new Error("the held-paths frame is truncated");
    const contents = frame.subarray(offset, offset + length);
    offset += length;
    return { repository, path, contents };
  });
  if (offset !== frame.length) throw new Error("the held-paths frame has trailing bytes");
  return { header, repositories: header.repositories, files };
}
