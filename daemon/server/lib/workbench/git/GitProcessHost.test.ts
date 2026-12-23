/*
 * No exports. Protect the git process host: bounded concurrency, background work yielding to foreground, runs billed to the operations that
 * queued them, spawns counted by subcommand and, for probes, by operation or untracked caller, slow failures reported with Git's reason, execFile-compatible failures with masked URL
 * credentials, abort kills, worker loss, sessions streaming stdout while holding their slot, a real worker round trip, and
 * real commands finishing while another process holds their pipes, warned about only through an opted-in report.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Worker } from "node:worker_threads";
import GitProcessHost, { GitProcessError, type GitProcessWorkerEvent, type GitProcessWorkerRequest } from "./GitProcessHost";
import operationUsage from "../../operation-usage";

class FakeWorker extends EventEmitter {
  readonly requests: GitProcessWorkerRequest[] = [];
  terminated = false;
  postMessage(request: GitProcessWorkerRequest) { this.requests.push(request); }
  unref() {}
  async terminate() { this.terminated = true; return 0; }
  reply(event: GitProcessWorkerEvent) { this.emit("message", event); }
  runs() { return this.requests.filter((request): request is Extract<GitProcessWorkerRequest, { kind: "run" }> => request.kind === "run"); }
}

function host(concurrency = 2) {
  const worker = new FakeWorker();
  return { worker, host: new GitProcessHost({ concurrency, createWorker: () => worker as unknown as Worker }) };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const ok = (id: number, text = "") => ({
  kind: "result" as const, id, code: 0, signal: null, overflow: false, stdout: new TextEncoder().encode(text), stderr: "",
});

test("commands beyond the concurrency bound wait for a slot", async () => {
  const { worker, host: git } = host(2);
  const results = [1, 2, 3].map(index => git.runText({ args: ["status", String(index)], cwd: "." }));
  await flush();
  assert.equal(worker.runs().length, 2);
  worker.reply(ok(worker.runs()[0]!.id, "first"));
  assert.equal(await results[0], "first");
  await flush();
  assert.equal(worker.runs().length, 3);
  for (const run of worker.runs().slice(1)) worker.reply(ok(run.id));
  await Promise.all(results);
});

test("a spawn probe counts the window's spawns by operation, naming the caller of untracked ones", async () => {
  const { worker, host: git } = host(4);
  const finish = git.spawnProbe();
  async function pollUpstream() { return await git.runText({ args: ["rev-list", "--count", "HEAD"], cwd: "." }); }
  const runs = [
    pollUpstream(),
    operationUsage.track("arc status", () => git.runText({ args: ["status"], cwd: "." })).completion,
  ];
  await flush();
  for (const run of worker.runs()) worker.reply(ok(run.id));
  await Promise.all(runs);
  const [total, byOperation] = finish();
  assert.equal(total, "git spawns: 2 (rev-list 1, status 1)");
  assert.match(byOperation ?? "", /arc status 1/u);
  assert.match(byOperation ?? "", /\(untracked\) pollUpstream GitProcessHost\.test\.ts:\d+ <- [^,]+ 1/u);
});

test("background commands leave the last free slot to foreground commands queued after them", async () => {
  const { worker, host: git } = host(3);
  const background = [1, 2, 3].map(index => git.background(() => git.runText({ args: ["sweep", String(index)], cwd: "." })));
  await flush();
  assert.deepEqual(worker.runs().map(run => run.args[1]), ["1", "2"]);
  const foreground = git.runText({ args: ["read"], cwd: "." });
  await flush();
  assert.deepEqual(worker.runs().map(run => run.args[1] ?? run.args[0]), ["1", "2", "read"]);
  worker.reply(ok(worker.runs()[0]!.id));
  await flush();
  assert.equal(worker.runs().length, 3);
  worker.reply(ok(worker.runs()[2]!.id, "fresh"));
  assert.equal(await foreground, "fresh");
  await flush();
  assert.deepEqual(worker.runs().map(run => run.args[1] ?? run.args[0]), ["1", "2", "read", "3"]);
  for (const run of worker.runs().slice(1)) if (run.args[0] === "sweep") worker.reply(ok(run.id));
  await Promise.all(background);
});

test("runs bill the operations that queued them, even when another operation's run finishing starts them", async () => {
  let clock = 0;
  const worker = new FakeWorker();
  const git = new GitProcessHost({ concurrency: 1, createWorker: () => worker as unknown as Worker, now: () => clock });
  let inner = null as ReturnType<typeof operationUsage.track<string>> | null;
  const first = operationUsage.track("first", async () => {
    await git.runText({ args: ["a1"], cwd: "." });
    inner = operationUsage.track("inner", () => git.background(() => git.runText({ args: ["a2"], cwd: "." })));
    return await inner.completion;
  });
  const second = operationUsage.track("second", () => git.runText({ args: ["b1"], cwd: "." }));
  await flush();
  clock = 100;
  worker.reply(ok(worker.runs()[0]!.id));
  await flush();
  assert.deepEqual(worker.runs().map(run => run.args[0]), ["a1", "b1"]);
  clock = 300;
  worker.reply(ok(worker.runs()[1]!.id, "b"));
  await flush();
  assert.deepEqual(worker.runs().map(run => run.args[0]), ["a1", "b1", "a2"]);
  clock = 350;
  worker.reply(ok(worker.runs()[2]!.id, "a"));
  assert.equal(await first.completion, "a");
  assert.equal(await second.completion, "b");
  assert.deepEqual(first.usage.git, { runs: 2, runningMs: 150, queuedMs: 200 });
  assert.deepEqual(inner!.usage.git, { runs: 1, runningMs: 50, queuedMs: 200 });
  assert.deepEqual(second.usage.git, { runs: 1, runningMs: 200, queuedMs: 100 });
});

test("operations count the processes they spawn by subcommand, past global options", async () => {
  const { worker, host: git } = host(2);
  const tracked = operationUsage.track("spawning", async () => {
    const runs = [
      git.runText({ args: ["-c", "core.quotePath=false", "--git-dir=/g", "status"], cwd: "." }),
      git.runText({ args: ["-C", "/repo", "status"], cwd: "." }),
    ];
    await flush();
    for (const run of worker.runs()) worker.reply(ok(run.id));
    await Promise.all(runs);
  });
  await tracked.completion;
  assert.deepEqual(tracked.usage.spawns, { status: 2 });
});

test("unsuccessful exits reject with execFile-shaped details", async () => {
  const { worker, host: git } = host();
  const result = git.run({ args: ["config", "--get", "x"], cwd: "." });
  await flush();
  worker.reply({ ...ok(worker.runs()[0]!.id, "partial"), code: 1, stderr: "nope" });
  const error = await result.then(() => null, (failure: unknown) => failure);
  assert.ok(error instanceof GitProcessError);
  assert.equal(error.code, 1);
  assert.equal(error.stderr, "nope");
  assert.equal(error.stdout, "partial");
});

test("failures mask URL credentials in their message and stderr but keep stdout exact", async () => {
  const { worker, host: git } = host();
  const result = git.run({ args: ["fetch", "https://user:secret@example.invalid/x.git"], cwd: "." });
  await flush();
  worker.reply({
    ...ok(worker.runs()[0]!.id, "https://data:kept@example.invalid"),
    code: 128, stderr: "fatal: unable to access 'https://token@example.invalid/x.git/'",
  });
  const error = await result.then(() => null, (failure: unknown) => failure);
  assert.ok(error instanceof GitProcessError);
  assert.doesNotMatch(error.message, /secret|token/u);
  assert.equal(error.stderr, "fatal: unable to access 'https://***@example.invalid/x.git/'");
  assert.equal(error.stdout, "https://data:kept@example.invalid");
});

test("a slow failing run's report says why Git failed", async () => {
  let clock = 0;
  const worker = new FakeWorker();
  const git = new GitProcessHost({ concurrency: 1, createWorker: () => worker as unknown as Worker, now: () => clock });
  const reported: Array<{ detail?: string | null; status: string }> = [];
  git.reportSlowRuns(entry => reported.push(entry));
  const result = git.run({ args: ["pack-objects"], cwd: "." }).catch(() => null);
  await flush();
  clock = 2_000;
  worker.reply({ ...ok(worker.runs()[0]!.id), code: 128, stderr: "error: inflate: data stream error\nfatal: loose object abc is corrupt\n" });
  await result;
  assert.equal(reported[0]?.status, "failed");
  assert.match(reported[0]?.detail ?? "", /exit 128: fatal: loose object abc is corrupt/u);
});

test("aborting a running command kills it and rejects", async () => {
  const { worker, host: git } = host();
  const controller = new AbortController();
  const result = git.run({ args: ["log"], cwd: ".", signal: controller.signal });
  await flush();
  const { id } = worker.runs()[0]!;
  controller.abort();
  assert.ok(worker.requests.some(request => request.kind === "kill" && request.id === id));
  worker.reply({ ...ok(id), code: null, signal: "SIGTERM" });
  await assert.rejects(result);
});

test("a lost worker fails what it was running", async () => {
  const { worker, host: git } = host();
  const pending = git.run({ args: ["status"], cwd: "." });
  await flush();
  const logged = console.error;
  console.error = () => {};
  try {
    worker.emit("exit", 1);
  } finally { console.error = logged; }
  await assert.rejects(pending, GitProcessError);
});

test("a session streams stdout as it arrives and holds its slot until it exits", async () => {
  const { worker, host: git } = host(1);
  const session = await git.open({ args: ["merge-tree", "--stdin"], cwd: "." });
  const waiting = git.runText({ args: ["status"], cwd: "." });
  await flush();
  const open = worker.requests.find(request => request.kind === "open")!;
  session.write("line\n");
  assert.deepEqual(worker.requests.at(-1), { kind: "write", id: open.id, input: "line\n" });
  worker.reply({ kind: "chunk", id: open.id, data: new TextEncoder().encode("answer") });
  assert.equal((await session.read())?.toString("utf8"), "answer");
  assert.equal(worker.runs().length, 0, "the session keeps the only slot");
  const closing = session.close();
  assert.ok(worker.requests.some(request => request.kind === "end" && request.id === open.id));
  worker.reply(ok(open.id));
  await closing;
  assert.equal(await session.read(), null);
  await flush();
  worker.reply(ok(worker.runs()[0]!.id, "next"));
  assert.equal(await waiting, "next");
});

test("a real worker runs git", async () => {
  const git = new GitProcessHost();
  try {
    assert.match(await git.runText({ args: ["--version"], cwd: process.cwd() }), /^git version /u);
  } finally {
    await git.dispose();
  }
});

test("commands finish from their exit when another process keeps their output pipe open, reporting it only once opted in", { timeout: 20_000 }, async () => {
  // A backgrounded sleep inherits stdout like a handle leaked into a concurrently spawned process; it prints its pid.
  const hold = ["-c", "alias.hold=!sleep 600 & p=$!; cat /proc/$p/winpid 2>/dev/null || echo $p", "hold"];
  const holders: number[] = [];
  const git = new GitProcessHost();
  const reported: unknown[] = [];
  git.reportSlowRuns(entry => { if (entry.status === "warning") reported.push(entry); });
  try {
    holders.push(Number((await git.runText({ args: hold, cwd: process.cwd() })).trim()));
    assert.equal(reported.length, 1);
  } finally {
    for (const pid of holders) if (pid > 0) try { process.kill(pid); } catch { /* already gone */ }
    await git.dispose();
  }
});
