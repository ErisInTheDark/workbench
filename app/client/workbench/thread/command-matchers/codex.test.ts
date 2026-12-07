/*
 * No production exports. Protects that Codex image views, stored or live, present as native reads naming their file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getNativeToolDisplay } from "../thread-command-matchers.ts";
import { readCodexImageViewCall } from "./codex.ts";

test("a stored or live Codex image view reads like a native read of its file", () => {
  const path = "C:/repo/shot.png";
  for (const item of [
    { type: "generic" as const, id: "stored", nativeType: "imageView", safeValue: { type: "imageView", id: "stored", path } },
    { type: "imageView" as const, id: "live", path },
  ]) {
    const call = readCodexImageViewCall(item);
    assert.ok(call);
    assert.equal(call.id, item.id);
    assert.equal(getNativeToolDisplay(call)?.readPath, path);
    assert.equal(readCodexImageViewCall(item), call, "unchanged items keep one presentation");
  }
  assert.equal(readCodexImageViewCall({ type: "generic", id: "other", nativeType: "sleep", safeValue: { path } }), null);
});
