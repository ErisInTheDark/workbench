/*
 * Exports:
 * - applyGitDelta: rebuild an object from its delta base and a Git pack delta.
 * - gitDeltaTargetSize: the size a delta produces, read from its first bytes alone.
 * Git's delta format: base and target sizes as little-endian base-128 varints, then copy-from-base and insert-literal
 * instructions.
 */

function varintReader(data: Buffer) {
  let position = 0;
  return {
    get position() { return position; },
    size() {
      let value = 0;
      let scale = 1;
      let byte: number;
      do {
        if (position >= data.length) throw new Error("Git delta header is truncated.");
        byte = data[position++]!;
        value += (byte & 0x7f) * scale;
        scale *= 128;
      } while (byte & 0x80);
      return value;
    },
  };
}

export function gitDeltaTargetSize(head: Buffer) {
  const reader = varintReader(head);
  reader.size();
  return reader.size();
}

export function applyGitDelta(base: Buffer, delta: Buffer) {
  const reader = varintReader(delta);
  if (reader.size() !== base.length) throw new Error("Git delta base size does not match.");
  const target = Buffer.allocUnsafe(reader.size());
  let position = reader.position;
  let written = 0;
  while (position < delta.length) {
    const op = delta[position++]!;
    if (op & 0x80) {
      let offset = 0;
      let length = 0;
      for (let bit = 0; bit < 4; bit += 1) if (op & (1 << bit)) offset += delta[position++]! * 2 ** (8 * bit);
      for (let bit = 0; bit < 3; bit += 1) if (op & (0x10 << bit)) length += delta[position++]! * 2 ** (8 * bit);
      if (!length) length = 0x10000;
      if (offset + length > base.length || written + length > target.length) throw new Error("Git delta copies out of range.");
      base.copy(target, written, offset, offset + length);
      written += length;
    } else if (op) {
      if (position + op > delta.length || written + op > target.length) throw new Error("Git delta inserts out of range.");
      delta.copy(target, written, position, position + op);
      position += op;
      written += op;
    } else {
      throw new Error("Git delta has a reserved instruction.");
    }
  }
  if (written !== target.length) throw new Error("Git delta result size does not match.");
  return target;
}
