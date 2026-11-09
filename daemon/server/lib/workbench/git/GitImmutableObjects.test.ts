/* No production exports. Protect that only found full-id objects are remembered and that memory stays inside its budget. */
import assert from "node:assert/strict";
import test from "node:test";

import GitImmutableObjects from "./GitImmutableObjects";

const id = (digit: string) => digit.repeat(40);
const tree = (digit: string, bytes: number) => ({ objectId: id(digit), type: "tree", size: bytes, contents: Buffer.alloc(bytes) });

test("only found objects named by full ids are remembered", () => {
  const cache = new GitImmutableObjects();
  cache.remember("root", "HEAD", { ...tree("a", 4), objectId: "HEAD" });
  cache.remember("root", id("a").slice(0, 12), tree("a", 4));
  assert.equal(cache.get("root", "HEAD", "contents"), null);
  assert.equal(cache.get("root", id("a").slice(0, 12), "contents"), null);
  assert.equal(cache.sizeBytes, 0);

  cache.remember("root", id("b"), { objectId: id("b"), type: "blob", size: 4, contents: Buffer.from("blob") });
  assert.equal(cache.get("root", id("b"), "contents"), null, "blob contents are not kept");
  assert.equal(cache.get("root", id("b"), "info")?.type, "blob");
  assert.equal(cache.get("other", id("b"), "info"), null, "presence is per repository");
});

test("least recently used objects leave once the byte budget is exceeded", () => {
  const cache = new GitImmutableObjects(3_000);
  cache.remember("root", id("a"), tree("a", 800));
  cache.remember("root", id("b"), tree("b", 800));
  cache.remember("root", id("c"), tree("c", 800));
  assert.ok(cache.get("root", id("a"), "contents"));
  cache.remember("root", id("d"), tree("d", 800));
  assert.ok(cache.sizeBytes <= 3_000);
  assert.equal(cache.get("root", id("b"), "contents"), null);
  assert.ok(cache.get("root", id("a"), "contents"));
  assert.ok(cache.get("root", id("d"), "contents"));
});
