/*
 * Exports: none. Tests protect which thread's approval mode governs a thread's asks.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { findApprovalModeThread } from "./WorkbenchInteractionsFeature";

type Entry =
  | { threadId: string; entryKind: "thread" | "draft" }
  | { threadId: string; entryKind: "subagent"; forwarded?: boolean; parentThreadId: string };

const entries = new Map<string, Entry>([
  ["root", { threadId: "root", entryKind: "thread" }],
  ["managed", { threadId: "managed", entryKind: "subagent", parentThreadId: "root" }],
  ["forwarded", { threadId: "forwarded", entryKind: "subagent", forwarded: true, parentThreadId: "managed" }],
  ["grandchild", { threadId: "grandchild", entryKind: "subagent", parentThreadId: "forwarded" }],
  ["orphan", { threadId: "orphan", entryKind: "subagent", parentThreadId: "missing" }],
]);
const find = async (threadId: string) => (await findApprovalModeThread(entries.get(threadId) ?? null,
  async child => entries.get(child.parentThreadId) ?? null))?.threadId ?? null;

test("a managed subagent follows the thread that manages its tree, and a forwarded one answers to its own mode", async () => {
  assert.equal(await find("root"), "root");
  assert.equal(await find("managed"), "root");
  assert.equal(await find("forwarded"), "forwarded", "the user works with a forwarded child directly, through its own composer");
  assert.equal(await find("grandchild"), "forwarded", "a forwarded child's own children follow it, not its parent");
  assert.equal(await find("orphan"), null);
});
