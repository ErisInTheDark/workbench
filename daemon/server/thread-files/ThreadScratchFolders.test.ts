/*
 * No production exports. Protects that a thread's scratch folder exists while it is open, goes when it closes (archived thread,
 * settled subagent) live or across a restart, comes back empty when the thread is used again, and never escapes its root.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ThreadScratchFolders from "./ThreadScratchFolders";

async function setup(closed: Record<string, boolean> = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "thread-scratch-"));
  const listeners = new Set<(threadId: string) => void>();
  const errors: unknown[] = [];
  const scratch = new ThreadScratchFolders({
    directory,
    threads: {
      onClosed: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      closed: async threadId => closed[threadId] ?? null,
    },
    onError: error => { errors.push(error); },
  });
  const close = (threadId: string) => { for (const listener of listeners) listener(threadId); };
  return { directory, scratch, close, errors, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

async function exists(folder: string) {
  try { return (await stat(folder)).isDirectory(); } catch { return false; }
}

test("a closed thread's scratch goes, and using the thread again brings it back empty", async () => {
  const { scratch, close, errors, cleanup } = await setup();
  try {
    scratch.start();
    const folder = await scratch.ensure("thread-1");
    await writeFile(path.join(folder, "notes.md"), "kept until archive");
    close("thread-1");
    await scratch.idle();
    assert.equal(await exists(folder), false);
    assert.equal(await scratch.ensure("thread-1"), folder);
    assert.deepEqual(await readdir(folder), []);
    assert.deepEqual(errors, []);
    await scratch.dispose();
  } finally {
    await cleanup();
  }
});

test("startup removes folders of threads already closed and keeps open or unknown ones", async () => {
  const { directory, scratch, cleanup } = await setup({ archived: true, open: false });
  try {
    for (const threadId of ["archived", "open", "unknown"]) await mkdir(path.join(directory, threadId));
    scratch.start();
    await scratch.idle();
    assert.deepEqual((await readdir(directory)).sort(), ["open", "unknown"]);
    await scratch.dispose();
  } finally {
    await cleanup();
  }
});

test("archived threads and settled subagents close; settled top-level threads stay open until archived", () => {
  assert.equal(ThreadScratchFolders.closes({ entryKind: "thread", metadata: { archived: true } }), true);
  assert.equal(ThreadScratchFolders.closes({ entryKind: "thread", metadata: { archived: false } }), false);
  assert.equal(ThreadScratchFolders.closes({ entryKind: "subagent", lifecycle: { settled: true } }), true);
  assert.equal(ThreadScratchFolders.closes({ entryKind: "subagent", lifecycle: { settled: false } }), false);
  assert.equal(ThreadScratchFolders.closes({ entryKind: "draft" }), false);
});

test("thread ids that could leave the scratch root are refused", async () => {
  const { scratch, cleanup } = await setup();
  try {
    await assert.rejects(scratch.ensure("../escape"));
    assert.throws(() => scratch.path("a/b"));
  } finally {
    await cleanup();
  }
});
