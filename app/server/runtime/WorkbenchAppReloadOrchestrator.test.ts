/*
 * No exports. Protect reload ordering (reload-all and picked scopes), admission exclusivity and update failure/repair boundaries.
 */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";
import WorkbenchAppReloadOrchestrator, { type WorkbenchAppReloadOrchestratorPorts } from "./WorkbenchAppReloadOrchestrator";
import type { WorkbenchReloadDirtSnapshot } from "workbench-shared/reload/workbench-reload";
import { DaemonIdSchema } from "workbench-shared/workbench/identity";

function dirt(...scopes: string[]): WorkbenchReloadDirtSnapshot {
  return { dirtyScopes: scopes.map(scope => ({ scope, destructive: false, description: scope })),
    pendingScopes: [], error: null };
}

function harness(overrides: Partial<WorkbenchAppReloadOrchestratorPorts> = {}) {
  const events: string[] = [];
  const busy: Array<string | null> = [];
  const ports: WorkbenchAppReloadOrchestratorPorts = {
    holdBusy: reason => { busy.push(reason); },
    readAppDirt: () => dirt("host:network", "client:http"),
    readDaemonDirt: async () => dirt("server:workspace"),
    isLocalDaemon: () => true,
    readControlDaemon: () => ({ dirt: null, update: null }),
    pullDaemon: async () => ({ fromSha: "a".repeat(40), toSha: "b".repeat(40), lockfileChanged: false }),
    prepareInstallationRuntime: async () => { events.push("runtime"); },
    refreshAppDirt: async () => { events.push("refresh"); },
    reloadDaemon: async scopes => { events.push(`daemon:${scopes.join(",")}`); },
    reloadHost: async scopes => { events.push(`host:${scopes.join(",")}`); },
    admitClient: scopes => ({
      response: { ok: true, state: "running", requestedScopes: scopes, queuedScopes: scopes,
        appliedScopes: [], startedAt: 1, completedAt: null, error: null },
      cancel: () => {},
      start: async () => { events.push(`client:${scopes.join(",")}`); },
    }),
    log: entry => { if (entry.status !== "ok") events.push(`warning:${plainProcessLog(entry)}`); },
    ...overrides,
  };
  return { owner: new WorkbenchAppReloadOrchestrator(ports), events, ports, busy };
}

test("an update stays busy through every running phase and releases on completion or failure", async () => {
  const pulled = harness();
  let busyWhilePulling: string | null | undefined;
  pulled.ports.pullDaemon = async () => {
    busyWhilePulling = pulled.busy.at(-1);
    return { fromSha: "a".repeat(40), toSha: "b".repeat(40), lockfileChanged: false };
  };
  await pulled.owner.admitPull(undefined, true).start();
  assert.notEqual(busyWhilePulling, null);
  assert.ok(pulled.busy.slice(0, -1).every(reason => reason !== null));
  assert.equal(pulled.busy.at(-1), null);

  const failed = harness({ pullDaemon: async () => { throw new Error("pull rejected"); } });
  await failed.owner.admitPull(undefined, true).start();
  assert.equal(failed.busy.at(-1), null);

  const restarting = harness({ readAppDirt: () => dirt("client:process"), readDaemonDirt: async () => null });
  await restarting.owner.admitReloadAll().start();
  assert.notEqual(restarting.busy.at(-1), null);
});

test("reload all completes daemon, host and client in order", async () => {
  const daemonEntered = Promise.withResolvers<void>();
  const hostEntered = Promise.withResolvers<void>();
  const daemonCompletion = Promise.withResolvers<void>();
  const hostCompletion = Promise.withResolvers<void>();
  let daemonDone = false;
  let hostDone = false;
  const { owner, events, ports } = harness();
  ports.reloadDaemon = async scopes => {
    events.push(`daemon:${scopes.join(",")}`);
    daemonEntered.resolve();
    await daemonCompletion.promise;
    daemonDone = true;
  };
  ports.reloadHost = async scopes => {
    events.push(`host:${scopes.join(",")}`);
    hostEntered.resolve();
    assert.equal(daemonDone, true);
    await hostCompletion.promise;
    hostDone = true;
  };
  const admitClient = ports.admitClient;
  ports.admitClient = scopes => { assert.equal(hostDone, true); return admitClient(scopes); };
  const work = owner.admitReloadAll().start();
  await daemonEntered.promise;
  assert.throws(() => owner.admitPull(undefined, true), /already running/u);
  assert.deepEqual(events, ["daemon:server:workspace"]);
  daemonCompletion.resolve();
  await hostEntered.promise;
  assert.deepEqual(events, ["daemon:server:workspace", "host:host:network"]);
  hostCompletion.resolve();
  await work;
  assert.deepEqual(events, ["daemon:server:workspace", "host:host:network", "client:client:http"]);
  assert.equal(owner.read().phase, "idle");
});

test("picked scopes reload exactly those scopes in daemon, host, client order without reading dirt", async () => {
  const { owner, events } = harness({ readDaemonDirt: async () => { throw new Error("picked reloads must not read dirt"); } });
  await owner.admitReloadScopes(undefined, ["client:runtime", "host:database", "server:turns", "server:topology"]).start();
  assert.deepEqual(events, ["daemon:server:turns,server:topology", "host:host:database", "client:client:runtime"]);
  assert.equal(owner.read().phase, "idle");
});

test("a failed picked step admits no app batch and frees the operation for a retry", async () => {
  let admitted = 0;
  const { owner, events, ports } = harness({ reloadHost: async () => { throw new Error("host rejected"); } });
  const admitClient = ports.admitClient;
  ports.admitClient = scopes => { admitted++; return admitClient(scopes); };
  await owner.admitReloadScopes(undefined, ["host:database", "client:runtime"]).start();
  assert.equal(admitted, 0);
  assert.equal(owner.read().phase, "failed");
  assert.equal(owner.read().error, "host rejected");
  ports.reloadHost = async scopes => { events.push(`host:${scopes.join(",")}`); };
  await owner.admitReloadScopes(undefined, ["host:database", "client:runtime"]).start();
  assert.equal(admitted, 1);
  assert.equal(owner.read().phase, "idle");
});

test("another device's picks keep only its server scopes", async () => {
  const remote = DaemonIdSchema.parse("67e323d5-949a-4c41-956f-1fa28905f034");
  const { owner, events } = harness({ isLocalDaemon: () => false });
  await owner.admitReloadScopes(remote, ["host:network", "server:core", "client:http"]).start();
  assert.deepEqual(events, ["daemon:server:core"]);
  assert.throws(() => owner.admitReloadScopes(remote, ["client:http"]), /No reload scopes/u);
});

test("process restart is published before client execution and subsumes client nodes", async () => {
  const { owner, ports } = harness({ readAppDirt: () => dirt("client:process", "client:http"),
    readDaemonDirt: async () => null });
  let observed = false;
  ports.admitClient = scopes => ({
    ...harness().ports.admitClient(scopes),
    start: async () => {
      assert.deepEqual(scopes, ["client:process"]);
      assert.equal(owner.read().phase, "restarting");
      observed = true;
    },
  });
  await owner.admitReloadAll().start();
  assert.ok(observed);
  assert.equal(owner.read().phase, "restarting");
  assert.throws(() => owner.admitReloadAll(), /already running/u);
});

test("admission reserves the operation before start and cancellation releases it", async () => {
  const { owner } = harness();
  const admission = owner.admitReloadAll();
  assert.throws(() => owner.admitPull(undefined, true), /already running/u);
  admission.cancel();
  await owner.admitPull(undefined, false).start();
  assert.equal(owner.read().phase, "idle");
});

test("pull failure persists and prevents refresh or reload; a later request clears it", async () => {
  const { owner, events, ports } = harness({ pullDaemon: async () => { throw new Error("pull rejected"); } });
  await owner.admitPull(undefined, true).start();
  assert.equal(owner.read().phase, "failed");
  assert.equal(owner.read().error, "pull rejected");
  assert.equal(events.length, 1);
  ports.pullDaemon = async () => ({ fromSha: "a".repeat(40), toSha: "b".repeat(40), lockfileChanged: false });
  const next = owner.admitPull(undefined, false);
  assert.equal(owner.read().error, null);
  await next.start();
  assert.equal(owner.read().phase, "idle");
});

test("a lockfile pull installs live with the pre-pull commit before reloading anything, then finishes idle", async () => {
  const { owner, events, ports } = harness({
    pullDaemon: async () => ({ fromSha: "a".repeat(40), toSha: "b".repeat(40), lockfileChanged: true }),
  });
  const admitClient = ports.admitClient;
  ports.admitClient = (scopes, options) => {
    if (scopes.includes("client:install")) assert.deepEqual(options, { installFromSha: "a".repeat(40) });
    else assert.equal(options, undefined);
    return admitClient(scopes);
  };
  await owner.admitPull(undefined, true).start();
  assert.deepEqual(events, [
    "runtime", "refresh", "client:client:install", "refresh", "daemon:server:workspace", "host:host:network", "client:client:http",
  ]);
  assert.equal(owner.read().phase, "idle");
});

test("an install's newly dirtied scopes join the batch, so a replaced package reloads only what loaded it", async () => {
  let installed = false;
  const { owner, events, ports } = harness({
    readAppDirt: () => installed ? dirt("client:http", "client:process") : dirt("client:http", "client:install"),
    readDaemonDirt: async () => installed ? dirt("server:workspace", "server:codex/runtime") : dirt("server:workspace"),
  });
  const admitClient = ports.admitClient;
  ports.admitClient = scopes => {
    const admission = admitClient(scopes);
    return { ...admission, start: async () => { await admission.start(); installed ||= scopes.includes("client:install"); } };
  };
  await owner.admitReloadAll().start();
  assert.deepEqual(events, [
    "client:client:install", "refresh", "daemon:server:workspace,server:codex/runtime", "client:client:process",
  ]);
  assert.equal(owner.read().phase, "restarting");

  installed = false;
  events.length = 0;
  const picked = new WorkbenchAppReloadOrchestrator(ports);
  await picked.admitReloadScopes(undefined, ["client:install"]).start();
  assert.deepEqual(events, ["client:client:install", "refresh", "daemon:server:codex/runtime", "client:client:process"],
    "a picked install adds only what it dirtied, never older unpicked dirt");
});

test("pull prepares the current checkout runtime even without a reload", async () => {
  const { owner, events } = harness();
  await owner.admitPull(undefined, false).start();
  assert.deepEqual(events, ["runtime"]);
  assert.equal(owner.read().phase, "idle");
});

test("runtime preparation failure prevents reload after a successful pull", async () => {
  const { owner, events } = harness({
    prepareInstallationRuntime: async () => { events.push("runtime"); throw new Error("runtime unavailable"); },
  });
  await owner.admitPull(undefined, true).start();
  assert.equal(events[0], "runtime");
  assert.match(events[1] ?? "", /^warning: RELOAD reload or update failed\n.*runtime unavailable/u);
  assert.equal(events.length, 2);
  assert.equal(owner.read().phase, "failed");
  assert.equal(owner.read().error, "runtime unavailable");
});

test("empty dirt succeeds without a reload admission", async () => {
  const { owner, events } = harness({ readAppDirt: () => dirt(), readDaemonDirt: async () => null });
  await owner.admitReloadAll().start();
  assert.deepEqual(events, []);
  assert.equal(owner.read().phase, "idle");
});

test("daemon failure stops later owners and survives an orchestrator handoff", async () => {
  const { owner, events, ports } = harness({ reloadDaemon: async () => { throw new Error("daemon rejected"); } });
  const transferred = new WorkbenchAppReloadOrchestrator(ports, owner.detachForReload());
  let updates = 0;
  transferred.subscribe(() => { updates++; });
  await owner.admitReloadAll().start();
  assert.equal(transferred.read().phase, "failed");
  assert.ok(updates > 0);
  assert.equal(events.length, 1);
});

test("another device reloads and updates only its own daemon, never this app's install or scopes", async () => {
  const remote = DaemonIdSchema.parse("67e323d5-949a-4c41-956f-1fa28905f034");
  const requests: unknown[] = [];
  const { owner, events } = harness({
    isLocalDaemon: () => false,
    readAppDirt: () => dirt("host:network", "client:process"),
    pullDaemon: async (daemonId, request) => {
      requests.push({ daemonId, request });
      return { fromSha: "a".repeat(40), toSha: "b".repeat(40), lockfileChanged: true };
    },
  });
  await owner.admitReloadAll(remote).start();
  assert.deepEqual(events, ["daemon:server:workspace"]);
  assert.equal(owner.read().phase, "idle");

  events.length = 0;
  await owner.admitPull(remote, true).start();
  assert.deepEqual(requests, [{ daemonId: remote, request: { withoutInstall: true } }]);
  assert.deepEqual(events, ["daemon:server:workspace"], "no local runtime prep, app refresh, install or app reload");
  assert.equal(owner.read().phase, "idle");
});

test("this device's pull may install", async () => {
  const requests: unknown[] = [];
  const { owner } = harness({ pullDaemon: async (_daemonId, request) => {
    requests.push(request);
    return { fromSha: "a".repeat(40), toSha: "b".repeat(40), lockfileChanged: false };
  } });
  await owner.admitPull(undefined, false).start();
  assert.deepEqual(requests, [{}]);
});

test("owner retirement cancels an active wait without advancing to reload", async () => {
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const { owner, events } = harness({
    readDaemonDirt: async (_daemonId, signal) => {
      entered();
      await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort",
        () => reject(signal!.reason), { once: true }));
      return null;
    },
  });
  const work = owner.admitReloadAll().start();
  await waiting;
  owner.cancelPending();
  await work;
  assert.equal(owner.read().phase, "failed");
  assert.equal(events.length, 1);
});
