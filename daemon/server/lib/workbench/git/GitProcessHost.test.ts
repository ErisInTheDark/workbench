/*
 * No exports. Protect the git process host: bounded concurrency, background work yielding to foreground, runs billed to the operations that
 * queued them, spawns counted by subcommand, execFile-compatible failures with masked URL
 * credentials, abort kills, streaming
 * relays, worker loss, a real worker round trip, and real commands finishing while another process holds their pipes.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { SHARE_ENV, Worker } from "node:worker_threads";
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

test("operations count the processes they spawn by subcommand, runs and streams alike", async () => {
  const { worker, host: git } = host(2);
  const tracked = operationUsage.track("spawning", async () => {
    git.open({ args: ["cat-file", "--batch-command"], cwd: "." });
    const runs = [
      git.runText({ args: ["-c", "core.quotePath=false", "--git-dir=/g", "status"], cwd: "." }),
      git.runText({ args: ["-C", "/repo", "status"], cwd: "." }),
    ];
    await flush();
    for (const run of worker.runs()) worker.reply(ok(run.id));
    await Promise.all(runs);
  });
  await tracked.completion;
  assert.deepEqual(tracked.usage.spawns, { "cat-file": 1, status: 2 });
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

test("streams relay data and close, and a lost worker fails what it was running", async () => {
  const { worker, host: git } = host();
  const child = git.open({ args: ["cat-file", "--batch-command"], cwd: "." });
  const open = worker.requests.find(request => request.kind === "open")!;
  const received: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => received.push(chunk.toString()));
  child.stdin.write("info HEAD\n");
  await flush();
  assert.ok(worker.requests.some(request => request.kind === "write"));
  worker.reply({ kind: "stdout", id: open.id, data: new TextEncoder().encode("abc commit 1\n") });
  await flush();
  assert.deepEqual(received, ["abc commit 1\n"]);

  const closed = new Promise<unknown>(resolve => child.once("close", resolve));
  const pending = git.run({ args: ["status"], cwd: "." });
  await flush();
  const errors: unknown[] = [];
  child.once("error", error => errors.push(error));
  const logged = console.error;
  console.error = () => {};
  try {
    worker.emit("exit", 1);
  } finally { console.error = logged; }
  await closed;
  assert.equal(errors.length, 1);
  await assert.rejects(pending, GitProcessError);
});

test("a real worker runs git and streams cat-file", async () => {
  const git = new GitProcessHost();
  try {
    assert.match(await git.runText({ args: ["--version"], cwd: process.cwd() }), /^git version /u);
    const child = git.open({ args: ["cat-file", "--batch-command"], cwd: process.cwd() });
    const output = new Promise<string>(resolve => child.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString())));
    child.stdin.write("info HEAD\n");
    assert.match(await output, /^[0-9a-f]+ commit \d+\n/u);
    const closed = new Promise(resolve => child.once("close", resolve));
    child.stdin.end();
    await closed;
  } finally {
    await git.dispose();
  }
});

test("commands finish from their exit when another process keeps their output pipe open", { timeout: 20_000 }, async () => {
  // A backgrounded sleep inherits stdout like a handle leaked into a concurrently spawned process; it prints its pid.
  const hold = ["-c", "alias.hold=!sleep 600 & p=$!; cat /proc/$p/winpid 2>/dev/null || echo $p", "hold"];
  const holders: number[] = [];
  const git = new GitProcessHost({
    createWorker: () => {
      const worker = new Worker(new URL("./git-process-worker-bootstrap.mjs", import.meta.url), { env: SHARE_ENV, stderr: true });
      worker.stderr.resume();
      return worker;
    },
  });
  try {
    holders.push(Number((await git.runText({ args: hold, cwd: process.cwd() })).trim()));
    const child = git.open({ args: hold, cwd: process.cwd() });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const code = await new Promise(resolve => child.once("close", resolve));
    holders.push(Number(output.trim()));
    assert.equal(code, 0);
  } finally {
    for (const pid of holders) if (pid > 0) try { process.kill(pid); } catch { /* already gone */ }
    await git.dispose();
  }
});
