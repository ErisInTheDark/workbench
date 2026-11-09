/* No production exports. Protect cold identity, private control, app detachment and durable service reopening. */
import assert from "node:assert/strict";
import { plainProcessLog } from "../../shared/process/process-log.ts";
import { execFile, spawn } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import WorkbenchService from "./WorkbenchService.ts";
import WorkbenchTemporaryDirectory from "../../shared/WorkbenchTemporaryDirectory.ts";
import WorkbenchServiceClient from "../../shared/process/WorkbenchServiceClient.ts";
import { WorkbenchDaemonIdentitySchema } from "../../shared/http/workbench-daemon-discovery.ts";
import WorkbenchProcessLease from "../../shared/process/WorkbenchProcessLease.ts";
import WorkbenchDaemonHost from "./WorkbenchDaemonHost.ts";
import type WorkbenchLocalDaemon from "../../shared/process/WorkbenchLocalDaemon.ts";

const exec = promisify(execFile);

test("foreground owner loss during host startup releases a late singleton lease", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-service-start-close-");
  const root = temporary.path;
  const dataRoot = path.join(root, "data");
  const service = new WorkbenchService({
    root, dataRoot, session: "cancelled-start",
    log: entry => assert.fail(entry.subject), restart: () => assert.fail("Cancelled startup cannot restart."),
  });
  context.after(async () => { await service.close(); await temporary.dispose(); });
  const starting = service.start();
  const rejected = assert.rejects(starting);
  await service.close();
  await rejected;
  const lease = await WorkbenchProcessLease.acquire(path.join(dataRoot, "service", "process-lease.sqlite3"));
  assert.ok(lease);
  await lease.dispose();
});

test("cold service reads and app detach preserve durable identity without waking a daemon", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-service-cold-");
  const root = temporary.path;
  const dataRoot = path.join(root, "data");
  const warnings: string[] = [];
  const services: WorkbenchService[] = [];
  let demanded = () => true;
  let demandChanged = () => {};
  const clients: WorkbenchServiceClient[] = [];
  let stopped!: () => void;
  let emergencyStops = 0;
  let activeDaemon: WorkbenchDaemonHost | null = null;
  const shutdownRequested = new Promise<void>(resolve => { stopped = resolve; });
  context.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await Promise.all(services.map(service => service.close()));
    await temporary.dispose();
  });
  await writeFile(path.join(root, "README.md"), "isolated host\n");
  for (const args of [
    ["init", "-q"], ["config", "user.email", "fixture@example.invalid"],
    ["config", "user.name", "Fixture"], ["add", "README.md"], ["commit", "-qm", "fixture"],
  ]) await exec("git", args, { cwd: root });
  const create = async (foreground = false) => {
    const service = new WorkbenchService({
      foreground,
      createDaemon: options => {
        demanded = options.hasDemand!;
        // This root holds no daemon, so every wake fails; a plain child keeps that failure off the platform container.
        const daemon = new WorkbenchDaemonHost({ ...options, spawnDaemon: () => spawn(
          process.execPath, ["-e", "process.exit(1)"], { stdio: ["ignore", "pipe", "pipe", "ipc"] },
        ) });
        activeDaemon = daemon;
        const publish = daemon.demandChanged.bind(daemon);
        context.mock.method(daemon, "demandChanged", () => { publish(); demandChanged(); });
        return daemon;
      },
      root, dataRoot, session: "cold-fixture",
      log: entry => warnings.push(plainProcessLog(entry)),
      restart: () => assert.fail("Cold reads must not request a restart."),
      stop: () => stopped(),
      emergencyStop: () => { emergencyStops++; },
    });
    services.push(service);
    return { service, endpoint: await service.start() };
  };
  const first = await create();
  const identity = first.service.identity();
  assert.equal(identity.state, "sleeping");
  assert.equal((await fetch(`${first.endpoint.origin}/healthz`)).status, 403);
  const metadata = WorkbenchDaemonIdentitySchema.parse(await (await fetch(`${first.endpoint.origin}/_workbench-service/identity`)).json());
  assert.equal(metadata.daemonId, identity.daemonId);
  assert.equal(metadata.state, "sleeping");
  const forged = await fetch(`${first.endpoint.origin}/_workbench-service/identity`, {
    headers: { "x-workbench-network-device": "forged", "x-workbench-network-token": "0".repeat(64) },
  });
  assert.equal(forged.status, 403);
  const client = new WorkbenchServiceClient({
    endpointPath: path.join(dataRoot, "service", "runtime.json"),
    log: entry => warnings.push(plainProcessLog(entry)),
  });
  clients.push(client);
  await client.start();
  await client.request({ method: "service/process/read" });
  assert.equal(demanded(), false, "a log viewer must not demand a daemon");
  await client.request({
    method: "service/app/register",
    registration: {
      appOrigin: "http://127.0.0.1:32123", visOrigin: null, ingressToken: "a".repeat(64),
      previewOrigin: null, previewHostPort: null, retainedHostPort: null, privateAppAllowed: true,
    },
  });
  await client.request({ method: "service/status/read" });
  assert.equal(demanded(), true, "registered apps retain the daemon without browser activity");
  assert.equal(client.getSnapshot().snapshot?.identity.state, "sleeping");
  const processInfo = await client.request({ method: "service/process/read" });
  assert.equal(processInfo.kind, "process");
  if (processInfo.kind !== "process") assert.fail("Missing process information.");
  assert.equal(processInfo.instanceId, first.endpoint.instanceId);
  await assert.rejects(client.request({
    method: "service/stop", instanceId: "00000000-0000-4000-8000-000000000000",
  }), /replaced/u);
  assert.equal(warnings.length, 1);
  warnings.length = 0;
  let sawPending = false;
  let finishReload!: () => void;
  const reloaded = new Promise<void>(resolve => { finishReload = resolve; });
  const unsubscribe = client.subscribe(() => {
    const dirt = client.getSnapshot().snapshot?.reloadDirt;
    if (dirt?.pendingScopes.length) sawPending = true;
    if (sawPending && dirt?.pendingScopes.length === 0) finishReload();
  });
  await client.request({ method: "service/reload", scopes: ["host:database"] });
  await reloaded;
  unsubscribe();
  assert.equal(client.getSnapshot().snapshot?.reloadDirt?.error, null);
  assert.equal(client.getSnapshot().snapshot?.identity.daemonId, identity.daemonId);
  assert.equal(client.getSnapshot().snapshot?.identity.state, "sleeping");
  let entered!: () => void;
  let release!: () => void;
  const stopEntered = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  context.mock.method(activeDaemon!, "restart", async () => { entered(); await held; });
  const viewerRestart = client.request({ method: "service/daemon/restart", instanceId: first.endpoint.instanceId });
  await stopEntered;
  await assert.rejects(client.request({
    method: "service/emergency/stop", instanceId: "00000000-0000-4000-8000-000000000000",
  }), /replaced/u);
  warnings.length = 0;
  await client.request({ method: "service/emergency/stop", instanceId: first.endpoint.instanceId });
  assert.equal(emergencyStops, 1);
  release();
  await viewerRestart;
  assert.equal(first.service.identity().state, "sleeping");
  let retries = 0;
  context.mock.method(activeDaemon!, "retryNow", () => { retries++; return true; });
  // `restart` fails this fixture, so an explicit retry must relaunch in place instead of replacing the host.
  await client.request({ method: "service/daemon/wake", retry: true });
  assert.equal(retries, 1);
  // A verified daemon this host does not own must never block stopping the host itself.
  const { standalone } = first.service as unknown as { standalone: WorkbenchLocalDaemon };
  context.mock.method(standalone, "getSnapshot", () => ({ failure: null, endpoint: {
    version: 1, instanceId: "6e1a6f64-af71-4639-b997-65d8f314b352", pid: 4242, origin: "http://127.0.0.1:32124",
  } }));
  await assert.rejects(client.request({ method: "service/daemon/restart", instanceId: first.endpoint.instanceId }), /pid 4242/u);
  warnings.length = 0;
  await client.request({ method: "service/stop", instanceId: first.endpoint.instanceId });
  await shutdownRequested;
  const detached = new Promise<void>(resolve => { demandChanged = resolve; });
  await client.close();
  await detached;
  assert.equal(demanded(), false);
  assert.equal((await fetch(`${first.endpoint.origin}/_workbench-service/identity`)).status, 200);
  await first.service.close();
  const next = await create(true);
  assert.equal(demanded(), true, "foreground ownership survives the absence of apps");
  assert.equal(next.service.identity().daemonId, identity.daemonId);
  assert.notEqual(next.endpoint.instanceId, first.endpoint.instanceId);
  assert.equal(next.service.identity().state, "sleeping");
  assert.deepEqual(warnings, []);
});
