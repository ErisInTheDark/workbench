/*
 * No production exports. Protect the one log line shape: status timing words, duration forms, and untrusted
 * text staying on one bounded line.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatLogDuration, formatProcessLog } from "./process-log";
import { stripTerminalStyle } from "./terminal-style";

const plain = (line: string) => stripTerminalStyle(line);

test("a line reads source, subject, status with its duration word, then dim detail", () => {
  assert.equal(plain(formatProcessLog({ source: "GIT", subject: "git add -A", status: "ok", elapsedMs: 5_049, detail: "workbench" })),
    " GIT git add -A ok in 5.0s (workbench)");
  assert.equal(plain(formatProcessLog({ source: "CLI", subject: "wb git arc status", status: "pending", elapsedMs: 2_000 })),
    " CLI wb git arc status pending after 2.0s");
  assert.equal(plain(formatProcessLog({ source: "LOOP", status: "blocked", elapsedMs: 2_400 })), " LOOP blocked 2.4s");
  assert.equal(plain(formatProcessLog({ source: "WS", subject: "stream", status: "behind", elapsedMs: 3_000 })), " WS stream behind for 3.0s");
});

test("durations read in milliseconds below a second and tenths of a second above", () => {
  assert.equal(formatLogDuration(812.4), "812ms");
  assert.equal(formatLogDuration(-5), "0ms");
  assert.equal(formatLogDuration(1_250), "1.3s");
});

test("untrusted multi-line text stays on one bounded line", () => {
  const line = plain(formatProcessLog({
    source: "CODEX", subject: "app-server\nforged line", status: "exited", detail: `stderr:\r\n${"x".repeat(5_000)}`,
  }));
  assert.ok(!/[\r\n]/u.test(line));
  assert.ok(line.startsWith(" CODEX app-server forged line exited (stderr: x"));
  assert.ok(line.length < 1_000);
});

test("an error follows its line, every line keeping the source and subject: message, first frames, then each cause", () => {
  const cause = Object.assign(new Error("disk full"), { stack: "Error: disk full\n    at write (b.ts:2:2)" });
  const error = Object.assign(new Error("save failed", { cause }), {
    stack: `Error: save failed\n${Array.from({ length: 10 }, (_value, index) => `    at frame${index} (a.ts:${index}:1)`).join("\n")}`,
  });
  const lines = plain(formatProcessLog({ source: "DB", subject: "writer save", status: "failed", error })).split("\n");
  assert.equal(lines[0], " DB writer save failed");
  assert.equal(lines[1], " DB writer save Error: save failed");
  assert.ok(lines.every(text => text.startsWith(" DB writer save ")), "a line lost its prefix");
  assert.ok(lines.filter(text => /frame\d/u.test(text)).length < 10, "frames are capped");
  assert.deepEqual(lines.slice(-2), [" DB writer save cause: Error: disk full", " DB writer save at write (b.ts:2:2)"]);
});

test("a multi-line failure reason keeps the prefix on every line", () => {
  const lines = plain(formatProcessLog({
    source: "CLI", subject: "wb rm", status: "error", error: "Path does not exist: a.tmp\nNothing was deleted.",
  })).split("\n");
  assert.deepEqual(lines, [" CLI wb rm error", " CLI wb rm Path does not exist: a.tmp", " CLI wb rm Nothing was deleted."]);
});

test("trace lines keep their order after the entry", () => {
  const lines = plain(formatProcessLog({ source: "LEASE", status: "waiting", trace: "at a (x.ts:1:1)\r\n\nat b (y.ts:2:2)" })).split("\n");
  assert.deepEqual(lines, [" LEASE waiting", " LEASE at a (x.ts:1:1)", " LEASE at b (y.ts:2:2)"]);
});
