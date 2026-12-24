/*
 * No production exports. Protects that downloads save exactly what was fetched, never reach local or private addresses (even
 * through redirects), stop at the size cap without leaving partial files, are found again by link, and live only until their
 * thread settles, including across restarts; and that attached files are received once per upload id by their own thread.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import Database from "better-sqlite3";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable } from "workbench-shared/database/schema/schema-definition";
import { mcpDownloads } from "../lib/workbench/database/schema/mcp-server-schema";
import ThreadToolFileStore, { type ThreadToolFileStoreOptions } from "./ThreadToolFileStore";

const PUBLIC = "203.0.113.10";

async function setup(
  responses: Record<string, () => Response>, addresses: Record<string, string> = {},
  overrides: Partial<ThreadToolFileStoreOptions> = {},
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mcp-downloads-"));
  const sqlite = new Database(":memory:");
  sqlite.exec(renderCreateTable(mcpDownloads));
  const tables = { [mcpDownloads.name]: mcpDownloads };
  const database: ThreadToolFileStoreOptions["database"] = {
    query: async <Row extends WorkbenchDatabaseRow>(query: Parameters<ThreadToolFileStoreOptions["database"]["query"]>[0]) => {
      const compiled = compileWorkbenchDatabaseStatement(tables, query);
      return sqlite.prepare(compiled.sql).all(...compiled.parameters) as Row[];
    },
    executeTransaction: async statements => sqlite.transaction(() => {
      let changes = 0;
      for (const statement of statements) {
        const compiled = compileWorkbenchDatabaseStatement(tables, statement);
        changes += sqlite.prepare(compiled.sql).run(...compiled.parameters).changes;
      }
      return { changes };
    })(),
  };
  const fetched: string[] = [];
  const errors: unknown[] = [];
  const settledThreads = new Map<string, boolean>();
  const listeners = new Set<(threadId: string) => void>();
  const create = () => new ThreadToolFileStore({
    directory, database,
    maxBytes: 64,
    onError: error => { errors.push(error); },
    threads: {
      onSettled: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      settled: async threadId => settledThreads.get(threadId) ?? null,
    },
    lookup: async host => [addresses[host] ?? PUBLIC],
    fetch: async input => {
      const url = String(input);
      fetched.push(url);
      const respond = responses[url];
      if (!respond) throw new Error(`unexpected fetch ${url}`);
      return respond();
    },
    ...overrides,
  });
  const store = create();
  return {
    store, create, directory, fetched, settledThreads,
    settle: (threadId: string) => { settledThreads.set(threadId, true); for (const listener of listeners) listener(threadId); },
    /** A settle event the thread's own `settled` answer does not agree with, such as a launch still awaiting its first message. */
    announceSettled: (threadId: string) => { for (const listener of listeners) listener(threadId); },
    files: async () => (await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name !== ".source.json").map(entry => entry.name),
    rows: () => sqlite.prepare("SELECT thread_id FROM mcp_downloads ORDER BY thread_id").all(),
    close: async () => {
      sqlite.close();
      await rm(directory, { recursive: true, force: true });
      assert.deepEqual(errors, []);
    },
  };
}

const signal = () => new AbortController().signal;
const THREAD = "thread-a";

test("a download is saved under its suggested name with its type and size", async () => {
  const { store, close } = await setup({
    "https://files.example.test/abc": () => new Response("<p>hi</p>", { headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  try {
    const saved = await store.download(THREAD, "https://files.example.test/abc", "Ali and the Zephyrum", signal());
    assert.equal(path.basename(saved.path), "Ali and the Zephyrum.html");
    assert.deepEqual({ name: saved.name, contentType: saved.contentType, bytes: saved.bytes }, {
      name: "Ali and the Zephyrum.html", contentType: "text/html", bytes: 9,
    });
    assert.equal(await readFile(saved.path, "utf8"), "<p>hi</p>");
  } finally { await close(); }
});

test("names come from Content-Disposition or the URL path, without path separators", async () => {
  const { store, close } = await setup({
    "https://files.example.test/report.csv": () => new Response("a,b", {
      headers: { "content-type": "text/csv", "content-disposition": "attachment; filename=\"../../evil.csv\"" },
    }),
    "https://files.example.test/dir/notes.txt": () => new Response("x", { headers: { "content-type": "text/plain" } }),
  });
  try {
    assert.equal((await store.download(THREAD, "https://files.example.test/report.csv", undefined, signal())).name, "evil.csv");
    assert.equal((await store.download(THREAD, "https://files.example.test/dir/notes.txt", undefined, signal())).name, "notes.txt");
  } finally { await close(); }
});

test("loopback and private hosts are refused, including when a redirect leads there", async () => {
  const { store, fetched, files, close } = await setup({
    "https://public.example.test/file": () => new Response(null, { status: 302, headers: { location: "https://internal.example.test/secret" } }),
  }, { "local.example.test": "127.0.0.1", "internal.example.test": "192.168.1.20", "v6.example.test": "::1" });
  try {
    for (const host of ["local.example.test", "v6.example.test"]) {
      await assert.rejects(store.download(THREAD, `https://${host}/x`, undefined, signal()), /local or private address/u);
    }
    await assert.rejects(store.download(THREAD, "https://public.example.test/file", undefined, signal()), /local or private address/u);
    assert.deepEqual(fetched, ["https://public.example.test/file"], "refused hosts are never fetched");
    assert.deepEqual(await files(), []);
  } finally { await close(); }
});

test("a download over the size cap is aborted and leaves no partial file", async () => {
  const { store, files, close } = await setup({
    "https://files.example.test/big": () => new Response("x".repeat(65), { headers: { "content-type": "text/plain" } }),
  });
  try {
    await assert.rejects(store.download(THREAD, "https://files.example.test/big", undefined, signal()), /larger than/u);
    assert.deepEqual(await files(), []);
  } finally { await close(); }
});

test("a kept result is readable JSON, replaced by its name, scoped to its thread and deleted when the thread settles", async () => {
  const { store, settle, settledThreads, files, rows, close } = await setup({});
  try {
    settledThreads.set(THREAD, false).set("thread-b", false);
    store.start();
    await store.idle();
    const first = await store.keep(THREAD, "doing", { cards: [{ id: "a" }] });
    assert.match(await readFile(first.path, "utf8"), /\n {2}"cards": \[/u, "pretty-printed so file tools can read slices");
    await store.keep(THREAD, "doing", { cards: [{ id: "b" }] });
    await store.keep("thread-b", "doing", { other: true });
    assert.deepEqual(await store.readKept(THREAD, "doing"), { cards: [{ id: "b" }] });
    assert.equal(await store.readKept(THREAD, "missing"), null);
    assert.deepEqual((await files()).sort(), ["doing.json", "doing.json"], "keeping a name again removes the old file");
    await assert.rejects(store.keep(THREAD, "../escape", {}), /names use/u);
    settle(THREAD);
    await store.dispose();
    assert.equal(await store.readKept(THREAD, "doing"), null);
    assert.deepEqual(rows(), [{ thread_id: "thread-b" }]);
  } finally { await close(); }
});

test("past its byte cap a thread drops its oldest kept results, never the newest", async () => {
  const { store, close } = await setup({}, {}, { maxKeptBytesPerThread: 60 });
  try {
    for (let index = 0; index < 4; index += 1) await store.keep(THREAD, `r${index}`, { value: "x".repeat(6) });
    assert.equal(await store.readKept(THREAD, "r0"), null);
    assert.equal(await store.readKept(THREAD, "r1"), null);
    assert.deepEqual(await store.readKept(THREAD, "r3"), { value: "xxxxxx" });
    await store.keep(THREAD, "huge", { value: "x".repeat(200) });
    assert.deepEqual(await store.readKept(THREAD, "huge"), { value: "x".repeat(200) });
  } finally { await close(); }
});

test("kept text stays raw so its lines can be read, and older JSON keeps reading", async () => {
  const { store, close } = await setup({});
  try {
    const kept = await store.keep(THREAD, "log", "one\ntwo\n");
    assert.equal(await readFile(kept.path, "utf8"), "one\ntwo\n");
    assert.equal(await store.readKept(THREAD, "log"), "one\ntwo\n");
    await store.keep(THREAD, "log", { now: "json" });
    assert.deepEqual(await store.readKept(THREAD, "log"), { now: "json" }, "a name holds one result across formats");
  } finally { await close(); }
});

test("spills are raw text, share kept results' cap, are no @result value, and go when the thread settles", async () => {
  const { store, settle, settledThreads, files, close } = await setup({}, {}, { maxKeptBytesPerThread: 60 });
  try {
    settledThreads.set(THREAD, false);
    store.start();
    await store.idle();
    await store.keep(THREAD, "old", { value: "x".repeat(20) });
    const spill = await store.spill(THREAD, `line one\n${"y".repeat(50)}\n`);
    assert.equal(await readFile(spill.path, "utf8"), `line one\n${"y".repeat(50)}\n`);
    assert.equal(await store.readKept(THREAD, "old"), null, "the oldest result went past the shared cap");
    assert.equal(await store.readKept(THREAD, "output"), null);
    settle(THREAD);
    await store.dispose();
    assert.deepEqual(await files(), []);
  } finally { await close(); }
});

const textFile = (body: string) => () => new Response(body, { headers: { "content-type": "text/plain" } });

test("a download is found again by the link asked for or where it landed, and a replacing refetch drops the earlier copy", async () => {
  let version = 0;
  let clock = 0;
  const { store, close } = await setup({
    "https://site.example.test/page": () => new Response(null, { status: 302, headers: { location: "/final" } }),
    "https://site.example.test/final": () => new Response(`<p>v${++version}</p>`, { headers: { "content-type": "text/html" } }),
  }, {}, { now: () => ++clock });
  try {
    const first = await store.download(THREAD, "https://site.example.test/page", undefined, signal(), { replace: true });
    assert.equal(first.url, "https://site.example.test/final");
    assert.equal((await store.findDownload(THREAD, "https://site.example.test/page"))?.path, first.path);
    assert.equal((await store.findDownload(THREAD, "https://site.example.test/final"))?.path, first.path);
    assert.equal(await store.findDownload("thread-b", "https://site.example.test/page"), null, "another thread's copy is not shared");
    assert.equal(await store.sourceUrl(first.path), "https://site.example.test/final");
    assert.equal(await store.sourceUrl(path.join(os.tmpdir(), "elsewhere", "page.html")), null, "only files this store saved have a source");
    const second = await store.download(THREAD, "https://site.example.test/page", undefined, signal(), { replace: true });
    assert.equal((await store.findDownload(THREAD, "https://site.example.test/page"))?.path, second.path);
    assert.equal(await readFile(second.path, "utf8"), "<p>v2</p>");
    await assert.rejects(readFile(first.path, "utf8"), { code: "ENOENT" });
  } finally { await close(); }
});

test("settling a thread deletes its downloads, and only its own", async () => {
  const { store, settle, settledThreads, files, rows, close } = await setup({
    "https://files.example.test/a.txt": textFile("a"), "https://files.example.test/b.txt": textFile("b"),
  });
  try {
    settledThreads.set(THREAD, false).set("thread-b", false);
    store.start();
    await store.idle();
    await store.download(THREAD, "https://files.example.test/a.txt", undefined, signal());
    await store.download("thread-b", "https://files.example.test/b.txt", undefined, signal());
    settle(THREAD);
    await store.dispose();
    assert.deepEqual(await files(), ["b.txt"]);
    assert.deepEqual(rows(), [{ thread_id: "thread-b" }]);
  } finally { await close(); }
});

test("an attached file is received once per upload id, only by its unsettled thread, and goes when the thread settles", async () => {
  const { store, settle, settledThreads, files, close } = await setup({}, {}, { maxUploadBytes: 8 });
  try {
    settledThreads.set(THREAD, false).set("thread-b", false).set("settled", true);
    store.start();
    await store.idle();
    const saved = await store.receive(THREAD, "upload-1", "../repo.zip", Readable.from([Buffer.from("zip")]), signal());
    assert.deepEqual({ name: saved.name, bytes: saved.bytes }, { name: "repo.zip", bytes: 3 });
    assert.equal(await readFile(saved.path, "utf8"), "zip");
    const again = await store.receive(THREAD, "upload-1", "repo.zip", Readable.from([Buffer.from("ignored")]), signal());
    assert.equal(again.path, saved.path, "a retried delivery answers the saved file");
    assert.deepEqual(await store.findUpload(THREAD, "upload-1"), saved);
    assert.equal(await store.findUpload("thread-b", "upload-1"), null);
    await assert.rejects(store.receive("thread-b", "upload-1", "x", Readable.from([]), signal()), /another thread/u);
    await assert.rejects(store.receive("settled", "upload-2", "x", Readable.from([]), signal()), /unsettled/u);
    await assert.rejects(store.receive(THREAD, "upload-3", "big.bin", Readable.from([Buffer.from("123456789")]), signal()),
      /larger than/u);
    assert.deepEqual(await files(), ["repo.zip"], "refused and oversized uploads leave nothing behind");
    settle(THREAD);
    await store.dispose();
    assert.deepEqual(await files(), []);
  } finally { await close(); }
});

test("a settle event keeps the files of a thread still taking input", async () => {
  const { store, announceSettled, settle, settledThreads, files, close } = await setup({});
  try {
    settledThreads.set(THREAD, false);
    store.start();
    await store.idle();
    await store.receive(THREAD, "upload-1", "notes.md", Readable.from([Buffer.from("notes")]), signal());
    announceSettled(THREAD);
    await store.idle();
    assert.deepEqual(await files(), ["notes.md"]);
    assert.ok(await store.findUpload(THREAD, "upload-1"));
    settle(THREAD);
    await store.idle();
    assert.deepEqual(await files(), []);
  } finally { await close(); }
});

test("a restart drops downloads of threads that settled meanwhile and folders nothing owns, keeping unknown threads' files", async () => {
  const { store, create, directory, settledThreads, files, rows, close } = await setup({
    "https://files.example.test/a.txt": textFile("a"), "https://files.example.test/b.txt": textFile("b"),
    "https://files.example.test/c.txt": textFile("c"),
  });
  try {
    settledThreads.set(THREAD, false).set("thread-b", false).set("thread-c", false);
    store.start();
    await store.idle();
    await store.download(THREAD, "https://files.example.test/a.txt", undefined, signal());
    await store.download("thread-b", "https://files.example.test/b.txt", undefined, signal());
    await store.download("thread-c", "https://files.example.test/c.txt", undefined, signal());
    await store.dispose();
    settledThreads.set(THREAD, true);
    settledThreads.delete("thread-b");
    await mkdir(path.join(directory, "crash-leftover"));
    const restarted = create();
    restarted.start();
    await restarted.dispose();
    assert.deepEqual((await files()).sort(), ["b.txt", "c.txt"]);
    assert.deepEqual(rows(), [{ thread_id: "thread-b" }, { thread_id: "thread-c" }]);
    assert.equal((await readdir(directory)).includes("crash-leftover"), false);
  } finally { await close(); }
});
