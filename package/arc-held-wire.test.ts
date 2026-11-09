/* No exports. Protect the arc-held frame: files map to their own bytes across repositories, and broken frames never decode. */
import assert from "node:assert/strict";
import test from "node:test";
import { decodeArcHeldFrame, encodeArcHeldFrame } from "./arc-held-wire.mjs";

test("a frame maps empty, absent and present files of several repositories to their own bytes", () => {
  const repositories = [{ repoRoot: "/one" }, { repoRoot: "/two" }];
  const files = [
    { repository: 0, path: "a.txt", contents: Buffer.from("alpha") },
    { repository: 0, path: "empty.txt", contents: Buffer.alloc(0) },
    { repository: 1, path: "gone.txt", contents: null },
    { repository: 1, path: "b.bin", contents: Buffer.from([0, 255, 10]) },
  ];
  const frame = Buffer.concat(encodeArcHeldFrame({ repositories, files }));
  const decoded = decodeArcHeldFrame(frame);
  assert.deepEqual(decoded.repositories, repositories);
  assert.deepEqual(decoded.files, files);
});

test("truncated, padded or foreign frames reject instead of misplacing bytes", () => {
  const frame = Buffer.concat(encodeArcHeldFrame({ repositories: [], files: [{ repository: 0, path: "a.txt", contents: Buffer.from("alpha") }] }));
  assert.throws(() => decodeArcHeldFrame(frame.subarray(0, frame.length - 1)), /truncated/u);
  assert.throws(() => decodeArcHeldFrame(Buffer.concat([frame, Buffer.from("x")])), /trailing/u);
  assert.throws(() => decodeArcHeldFrame(Buffer.from("{\"repositories\":[]}")), /magic/u);
});
