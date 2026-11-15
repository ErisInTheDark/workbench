/*
 * No exports. Protect checkout cache reuse: immutable blobs hit across trees, digests outlive evicted bytes, attributes
 * split entries, and a read larger than the budget keeps what fits instead of evicting its own bytes.
 */
import assert from "node:assert/strict";
import test from "node:test";

import GitCheckoutCache, { checkoutDigest, type GitCheckoutRepository } from "./GitCheckoutCache";

/** Trees as path -> blob id; a blob's checkout bytes are its id repeated, so sizes are known. */
function repository(trees: Record<string, Record<string, string>>) {
  const reads: string[][] = [];
  const fake: GitCheckoutRepository = {
    root: "/repo",
    listTreePaths: async tree => Object.keys(trees[tree!]!),
    readTreeEntries: async (tree, paths) => new Map(paths.map(file => {
      const id = trees[tree]![file];
      return [file, id ? { id, mode: "100644" } : null];
    })),
    readCheckoutBytes: async (tree, paths) => {
      reads.push([...paths]);
      return new Map(paths.flatMap(file => trees[tree]![file] ? [[file, Buffer.from(trees[tree]![file]!.repeat(4))]] : []));
    },
  };
  return { fake, reads };
}

test("blobs a new tree shares hit, digests outlive evicted bytes, and attribute changes miss", async () => {
  const { fake, reads } = repository({
    first: { "a.txt": "aaaa", "b.txt": "bbbb", ".gitattributes": "attr1" },
    second: { "a.txt": "aaaa", "b.txt": "cccc", ".gitattributes": "attr1" },
    third: { "a.txt": "aaaa", ".gitattributes": "attr2" },
  });
  const cache = new GitCheckoutCache(20);
  assert.deepEqual(await cache.readDigests(fake, "first", ["a.txt", "b.txt", "gone.txt"]), new Map([
    ["a.txt", checkoutDigest(Buffer.from("aaaa".repeat(4)))], ["b.txt", checkoutDigest(Buffer.from("bbbb".repeat(4)))], ["gone.txt", null],
  ]));
  assert.deepEqual(reads, [["a.txt", "b.txt"]]);
  await cache.readDigests(fake, "second", ["a.txt", "b.txt"]);
  assert.deepEqual(reads.at(-1), ["b.txt"], "only the changed blob is read for a new tree");
  // A 20-byte budget keeps one 16-byte file: a.txt's bytes were evicted, its digest was not.
  await cache.readDigests(fake, "first", ["a.txt"]);
  assert.equal(reads.length, 2, "digests survive byte eviction");
  assert.deepEqual(await cache.readBytes(fake, "first", ["a.txt"]), new Map([["a.txt", Buffer.from("aaaa".repeat(4))]]));
  assert.deepEqual(reads.at(-1), ["a.txt"], "evicted bytes are read again");
  await cache.readDigests(fake, "third", ["a.txt"]);
  assert.deepEqual(reads.at(-1), ["a.txt"], "a tree with other attributes never reuses filtered bytes");
  assert.ok(cache.sizeBytes <= 20);
});

test("a repeated read larger than the byte budget keeps rereading only what never fit", async () => {
  const files = { "a.txt": "aaaa", "b.txt": "bbbb", "c.txt": "cccc", "d.txt": "dddd" };
  const { fake, reads } = repository({ tree: files });
  // Two 16-byte files fit.
  const cache = new GitCheckoutCache(40);
  const paths = Object.keys(files);
  for (let round = 0; round < 3; round++) await cache.readBytes(fake, "tree", paths);
  assert.deepEqual(reads, [paths, ["c.txt", "d.txt"], ["c.txt", "d.txt"]]);
  assert.ok(cache.sizeBytes <= 40);
});
