/* No production exports. Tests protect kept native Reads: only large text reads shrink, to whole leading lines in Read's own shape. */
import assert from "node:assert/strict";
import test from "node:test";
import { keepClaudeRead } from "./claude-read-keep.ts";

const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index + 1} ${"x".repeat(30)}`);
const read = (content: string, extra: Record<string, unknown> = {}) => ({
  type: "text",
  file: { filePath: "C:/repo/big.ts", content, numLines: content.split("\n").length, startLine: 41, totalLines: 5_000, ...extra },
});
/** One token per four characters, like code text. */
const measure = async (text: string) => Math.ceil(text.length / 4);

test("a read over the kept limit keeps whole leading lines in Read's shape, numbered from its own start", async () => {
  const kept = await keepClaudeRead(read(lines.join("\n"), { truncatedByTokenCap: true }), { measure });
  assert.ok(kept);
  const { file } = kept.output;
  assert.ok(lines.join("\n").startsWith(`${file.content}\n`), "only whole lines from the start survive");
  assert.equal(file.numLines, file.content.split("\n").length);
  assert.ok(await measure(file.content) <= 2_000);
  assert.deepEqual({ ...file, content: "", numLines: 0 }, { ...read("").file, content: "", numLines: 0, truncatedByTokenCap: true });
  assert.match(kept.note, new RegExp(`lines 41-${40 + file.numLines} of 5000`, "u"));
  assert.match(kept.note, /offset and limit/u);
});

test("small reads, non-text reads and unknown shapes pass through untouched", async () => {
  assert.equal(await keepClaudeRead(read(lines.slice(0, 50).join("\n")), { measure }), null);
  assert.equal(await keepClaudeRead({ type: "image", file: { base64: "x".repeat(100_000), type: "image/png" } }, { measure }), null);
  assert.equal(await keepClaudeRead({ type: "text", file: { content: 5 } }, { measure }), null);
  assert.equal(await keepClaudeRead("plain", { measure }), null);
});

test("one giant line keeps its start rather than nothing", async () => {
  const kept = await keepClaudeRead(read("y".repeat(200_000)), { measure });
  assert.ok(kept);
  assert.equal(kept.output.file.numLines, 1);
  assert.ok(kept.output.file.content.length > 0 && kept.output.file.content.length < 200_000);
});
