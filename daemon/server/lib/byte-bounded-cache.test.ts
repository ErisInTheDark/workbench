/*
 * Exports: none. Protect process-wide byte-bounded caches: a cache built later under the same name (as each reload
 * generation builds its own) shares the entries and the budget instead of starting a second copy.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import ByteBoundedCache from "./byte-bounded-cache";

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
