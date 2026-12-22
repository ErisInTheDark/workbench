/*
 * Exports: none. Protect a mirrored thread's routed shell end to end over a relay that carries no cancellation: content
 * reaches the peer before the command, output follows live, changes come back, and stopping the call stops the peer's
 * command, which only its own thread may stop.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteCall, RemoteCaller } from "workbench-shared/workbench/network/network-remote-calls";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchShellRunResult } from "../providers/provider-execution";
import WorkbenchMirrorShell, { WorkbenchMirrorShellRuns } from "./WorkbenchMirrorShell";
import type { WorkbenchShellObserver } from "./WorkbenchShellRunner";

const sourceDaemon = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
const peerDaemon = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002");
const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-0000000000aa");
const sendId = "00000000-0000-4000-8000-0000000000bb";
const remoteCaller: RemoteCaller = { daemonId: sourceDaemon, hostname: "desktop", threadId, title: "sender" };
const never = new AbortController().signal;

type Execute = ConstructorParameters<typeof WorkbenchMirrorShellRuns>[0]["execute"];

/** Settles when `signal` aborts, as a local relay request gives up while the remote side carries on. */
const abandoned = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

function setup(execute: Execute) {
  const events: string[] = [];
  const runIds: string[] = [];
  const runs = new WorkbenchMirrorShellRuns({
    mirrors: {
      replicaRoot: async () => "/peer/workbench",
      snapshot: async () => { events.push("snapshot"); return "tree"; },
      exportPullBack: async () => ({ sendId, sendRef: "ref", commit: "c", paths: 1 }),
    },
    execute,
  });
  const shell = new WorkbenchMirrorShell({
    mirrors: {
      route: async () => ({
        root: "/src/workbench",
        peer: { daemonId: peerDaemon, projectId: ProjectIdSchema.parse("peer"), hostname: "server", rootPath: "/peer/workbench" },
        shell: "bash", platform: "linux",
      }),
      barrier: async () => { events.push("barrier"); },
      pullBack: async (_thread, _root, pulled) => { events.push(`pull ${pulled}`); return { written: 1, kept: [] }; },
    },
    // The relay forwards no cancellation: the peer side always runs on, only the local wait gives up.
    call: async (_caller, _daemonId, call: RemoteCall, signal) => {
      const run = (): Promise<unknown> => {
        switch (call.kind) {
          case "mirrorShell": runIds.push(call.runId); return runs.run(remoteCaller, call, never);
          case "mirrorShellTail": return runs.tail(remoteCaller, call, never);
          case "mirrorShellStop": runs.stop(remoteCaller, call.runId); return Promise.resolve(null);
          default: throw new Error(`unexpected ${call.kind}`);
        }
      };
      return await Promise.race([run(), abandoned(signal)]);
    },
    title: async () => "sender",
  });
  const route = async () => {
    const routed = await shell.route({ harness: "codex", threadId, cwd: "/src/workbench" }, { command: "pnpm test", workdir: "app" }, async () => {
      throw new Error("no approval asked");
    });
    assert.ok(routed);
    return routed;
  };
  return { events, runs, runIds, route };
}

test("a routed command runs after its content arrives, streams output as it prints, and brings its changes back", async () => {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const { events, route } = setup(async (input, _signal, observer) => {
    events.push(`run ${input.cwd}`);
    observer.output?.("stdout", Buffer.from("one\n"));
    await released;
    observer.output?.("stdout", Buffer.from("two\n"));
    return { exitCode: 0, stdout: "one\ntwo\n", stderr: "", shell: "bash", cwd: input.cwd };
  });
  const routed = await route();
  assert.equal(routed.prepared.cwd, "/peer/workbench/app");
  const seen: string[] = [];
  let first!: () => void;
  const printed = new Promise<void>(resolve => { first = resolve; });
  const observer: WorkbenchShellObserver = {
    queued: () => undefined, admitted: () => undefined,
    output: (_stream, chunk) => { seen.push(chunk.toString("utf8")); first(); },
  };
  const result: Promise<WorkbenchShellRunResult> = routed.execute(new AbortController().signal, observer);
  await printed;
  assert.deepEqual(seen, ["one\n"]);
  release();
  const finished = await result;
  assert.deepEqual(seen, ["one\n", "two\n"]);
  assert.equal(finished.exitCode, 0);
  assert.match(finished.stdout, /^one\ntwo\n\[ran on server in [^\]]+app\]\n\[brought back 1 changed file\]\n$/u);
  assert.deepEqual(events.filter(event => event !== "snapshot").map(event => event.split(" ")[0]), ["barrier", "run", "pull"]);
  assert.ok(events.includes(`pull ${sendId}`));
});

test("stopping the call stops the peer's command, which no other thread can stop", async () => {
  let peerSignal: AbortSignal | null = null;
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const { runs, runIds, route } = setup(async (_input, signal) => {
    peerSignal = signal;
    started();
    await abandoned(signal);
    throw new Error("unreachable");
  });
  const routed = await route();
  const call = new AbortController();
  const result = routed.execute(call.signal);
  await running;
  runs.stop({ ...remoteCaller, threadId: WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-0000000000cc") }, runIds[0]!);
  assert.equal(peerSignal!.aborted, false);
  const stopped = new Promise<void>(resolve => peerSignal!.addEventListener("abort", () => resolve(), { once: true }));
  call.abort(new Error("caller stopped"));
  await assert.rejects(result, /caller stopped/u);
  await stopped;
  assert.equal(peerSignal!.aborted, true);
});
