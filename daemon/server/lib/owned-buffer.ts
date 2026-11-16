/*
 * Exports:
 * - default ownedBuffer: the bytes in a buffer that owns exactly them, for anything kept past the current operation.
 *   Node carves small buffers (and zlib's inflate output) out of shared 64 KB pool slabs, so keeping a 300-byte view
 *   keeps its whole slab alive; `Buffer.alloc` never draws from the pool.
 */
export default function ownedBuffer(bytes: Buffer): Buffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes;
  const owned = Buffer.alloc(bytes.byteLength);
  bytes.copy(owned);
  return owned;
}
