/*
 * Exports: none. Protect byte-bounded caches: eviction drops the least recently used entries first and never keeps an
 * entry larger than the budget; a process-wide cache built later under the same name (as each reload generation builds its
 * own) shares the entries and the budget instead of starting a second copy.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import ByteBoundedCache from "./byte-bounded-cache";

test("eviction drops the least recently used entries first, and an entry over budget is never kept", () => {
  const cache = new ByteBoundedCache<string>(10);
  cache.set("a", "a", 4);
  cache.set("b", "b", 4);
  assert.equal(cache.get("a"), "a");
  cache.set("c", "c", 4);
  assert.deepEqual(["a", "b", "c"].map(key => cache.peek(key)), ["a", undefined, "c"], "a was used after b, so b goes");
  cache.set("a", "a again", 7);
  assert.deepEqual(["a", "c"].map(key => cache.peek(key)), ["a again", undefined], "a replaced is the newest, so c goes");
  cache.set("huge", "huge", 11);
  assert.equal(cache.peek("huge"), undefined);
  assert.equal(cache.bytes, 7);
});

test("a later cache under the same name shares the earlier one's entries and budget", () => {
  const name = `test-${randomUUID()}`;
  const earlier = ByteBoundedCache.processWide<string>(name, 10);
  earlier.set("kept", "four", 4);
  const later = ByteBoundedCache.processWide<string>(name, 10);
  assert.equal(later.get("kept"), "four");
  later.set("large", "eight bytes", 8);
  assert.equal(earlier.peek("kept"), undefined, "the shared budget evicted the least recently used entry");
  assert.equal(earlier.bytes, 8);
  assert.equal(ByteBoundedCache.processWide<string>(`test-${randomUUID()}`, 10).bytes, 0, "other names stay apart");
});
