/* No production exports. Tests protect Claude prompt translation for text and image input. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudePromptContent, prefixClaudePrompt } from "./claude-prompt-content";

const text = (value: string) => ({ type: "text" as const, text: value, text_elements: [] });
const png = (data: string) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data } });

test("text-only input stays the exact newline-joined string Claude already receives", async () => {
  assert.equal(await claudePromptContent([
    text("hello"), { type: "skill", name: "react", path: "C:/skills/react" }, { type: "mention", name: "a", path: "src/a.ts" },
  ]), "hello\n/react\n@src/a.ts");
});

test("images become content blocks in input order alongside merged text", async context => {
  const dir = await mkdtemp(join(tmpdir(), "claude-prompt-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "shot.PNG");
  await writeFile(path, Buffer.from("local-bytes"));
  assert.deepEqual(await claudePromptContent([
    text("look"), text("here"), { type: "image", url: "data:image/png;base64,AAAA" },
    { type: "localImage", path }, { type: "image", url: "https://example.com/a.webp" }, text("thanks"),
  ]), [
    { type: "text", text: "look\nhere" }, png("AAAA"), png(Buffer.from("local-bytes").toString("base64")),
    { type: "image", source: { type: "url", url: "https://example.com/a.webp" } }, { type: "text", text: "thanks" },
  ]);
});

test("explicit attachment references add a provider map without nesting or changing images", async () => {
  const prompt = "compare #[attach:2] with #[attach:1]";
  const input = [text(prompt), { type: "image" as const, url: "data:image/png;base64,AAAA" },
    { type: "image" as const, url: "data:image/png;base64,BBBB" }];
  const before = structuredClone(input);
  const content = await claudePromptContent(input);
  assert.ok(Array.isArray(content));
  assert.deepEqual(content.filter(block => block.type === "image"), [png("AAAA"), png("BBBB")]);
  const texts = content.filter(block => block.type === "text").map(block => block.text);
  assert.equal(texts[0], prompt);
  assert.equal(texts.length, 2);
  for (const number of [1, 2]) assert.ok(texts[1]!.includes(`#[attach:${number}] = image ${number} in this message`));
  assert.deepEqual(input, before);
});

test("attached files share attachment numbers with images in message order, so references keep pointing at the right one", async () => {
  const content = await claudePromptContent([
    text("unzip #[attach:1], then compare with #[attach:2]"),
    { type: "file", name: "repo.zip", path: "C:/cache/repo.zip" },
    { type: "image", url: "data:image/png;base64,AAAA" },
  ]);
  assert.ok(Array.isArray(content));
  const texts = content.filter(block => block.type === "text").map(block => block.text);
  assert.match(texts[0]!, /<wb:attachment id="attach:1" file="repo\.zip" path="C:\/cache\/repo\.zip" \/>/u);
  assert.ok(texts.at(-1)!.includes("#[attach:2] = image 1 in this message"));
  assert.equal(await claudePromptContent([{ type: "file", name: "a.txt", path: "/a.txt" }]),
    "<wb:attachment id=\"attach:1\" file=\"a.txt\" path=\"/a.txt\" />");
});

test("removed mentions and ordinary file mentions do not annotate images, and references without images stay unchanged", async () => {
  for (const prompt of ["#[attach:removed]", "#[src/file.ts]", "#[attach:0]"]) {
    assert.deepEqual(await claudePromptContent([text(prompt), { type: "image", url: "data:image/png;base64,AAAA" }]),
      [{ type: "text", text: prompt }, png("AAAA")]);
  }
  assert.equal(await claudePromptContent([text("see #[attach:1]")]), "see #[attach:1]");
});

test("input Claude cannot read is rejected before a turn starts", async () => {
  await assert.rejects(claudePromptContent([{ type: "image", url: "data:image/svg+xml;base64,AAAA" }]), /image\/svg\+xml/u);
  await assert.rejects(claudePromptContent([{ type: "localImage", path: "C:/missing/shot.bmp" }]), /\.bmp/u);
  await assert.rejects(claudePromptContent([{ type: "image", url: "file:///C:/shot.png" }]), /data URL/u);
  await assert.rejects(claudePromptContent([{ type: "localAudio", path: "C:/a.wav" }]), /localAudio/u);
});

test("prefixes lead the prompt whether it starts with text or an image", () => {
  assert.equal(prefixClaudePrompt("ctx", "hi"), "ctx\n\nhi");
  assert.deepEqual(prefixClaudePrompt("ctx", [{ type: "text", text: "hi" }, png("A")]), [{ type: "text", text: "ctx\n\nhi" }, png("A")]);
  assert.deepEqual(prefixClaudePrompt("ctx", [png("A")]), [{ type: "text", text: "ctx" }, png("A")]);
});
