/*
 * No exports. Protect which absolute paths thread markdown asks the daemon to resolve as external roots, file URIs included.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectPlaintextAbsoluteFileLinkPaths, parsePlaintextProjectFileLink } from "./markdown-file-autolinks";

test("absolute paths and local file URIs are collected once each, without their locations", () => {
  assert.deepEqual(
    collectPlaintextAbsoluteFileLinkPaths("[d](file:///C:/git/rust/disk.blood#L79-L85), C:/git/rust/disk.blood:3 and file:///home/x.ts"),
    ["C:/git/rust/disk.blood", "/home/x.ts"],
  );
});

test("a bare file URI autolinks to its file and line", () => {
  const text = "see file:///C:/git/rust/disk.blood#L79.";
  const link = parsePlaintextProjectFileLink(text, 4);
  assert.deepEqual([link?.openPath, link?.lineNumber, link?.end], ["C:/git/rust/disk.blood", 79, text.length - 1]);
});
