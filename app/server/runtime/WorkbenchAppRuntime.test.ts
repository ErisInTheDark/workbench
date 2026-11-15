/*
 * No production exports. Tests protect the thin process boundary, app source ownership, and live database replacement.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import { Socket } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import type WorkbenchFrontendCompiler from "../WorkbenchFrontendCompiler.ts";
import type WorkbenchAppStateRepository from "../state/WorkbenchAppStateRepository.ts";
import WorkbenchNetworkController from "../network/WorkbenchNetworkController.ts";
import WorkbenchFrontendServer from "../WorkbenchFrontendServer.ts";
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import WorkbenchAppRuntime from "./WorkbenchAppRuntime.ts";
import AppCompilerNode from "./AppCompilerNode.ts";
import type { AppProcessContext } from "./app-process-context.ts";
import type { AppRuntimeObjects } from "./app-runtime-objects.ts";
import type { ReloadableNodeBuild } from "workbench-shared/reload/ReloadableNode";
import {
  WorkspaceObservationDeltaSchema, WorkspaceObservationSchema, workspaceObservationShape,
  type WorkspaceObservation, type WorkspaceQuery,
} from "workbench-shared/workbench/workspace/workspace-observation";
import { applyObservationDelta } from "workbench-shared/workbench/workspace/observation-patch";

const appDirectoryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
require("../WorkbenchAppProcess.ts");

function nextSocketFrame(socket: WebSocket, match: (frame: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>(resolve => {
    const receive = (value: Buffer) => {
      const frame = JSON.parse(value.toString()) as Record<string, unknown>;
      if (!match(frame)) return;
      socket.off("message", receive);
      resolve(frame);
    };
    socket.on("message", receive);
  });
}

/** Follow one observation like the browser does: the observe result, then keyed deltas, until it settles. */
async function observeWorkspace(socket: WebSocket, id: number, query: WorkspaceQuery) {
  const subscriptionId = randomUUID();
  let value: WorkspaceObservation | null = null;
  let failure: unknown;
  const received = nextSocketFrame(socket, frame => {
    if (frame.id === id) {
      if (frame.error) { failure = frame.error; return true; }
      value = WorkspaceObservationSchema.parse(frame.result);
    } else if (frame.kind === "workspaceDelta" && value) {
      const delta = WorkspaceObservationDeltaSchema.parse(frame.delta);
      if (delta.subscriptionId !== subscriptionId) return false;
      const held = { wire: value, view: value };
      value = { ...applyObservationDelta(held, delta.delta, workspaceObservationShape(value.kind)).view, revision: delta.revision };
    }
    return value !== null && (value.phase === "current" || value.phase === "failed");
  });
  socket.send(JSON.stringify({ id, method: "workspace/observe", params: { subscriptionId, generation: 1, query } }));
  await received;
  assert.equal(failure, undefined);
  const observation = value as WorkspaceObservation | null;
  assert.ok(observation);
  assert.equal(observation.phase, "current", observation.failure ?? "Workspace observation failed.");
  return observation;
}

function localRequest(chunks: string[]) {
  const request = Readable.from(chunks) as import("node:http").IncomingMessage;
  const socket = new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
  request.socket = socket;
  request.headers = {};
  return request;
}
class TestResponse extends EventEmitter {
  body = "";
  statusCode = 0;
  writableFinished = false;

  write(body: string) { this.body += body; return true; }

  end(body?: string | Buffer) {
    if (body !== undefined) this.body += body.toString();
    this.writableFinished = true;
    this.emit("finish");
    return this;
  }

  writeHead(statusCode: number) {
    this.statusCode = statusCode;
    return this;
  }
}

function runtime() {
  const compiler = {
    close: async () => {},
    shutdown: async () => {},
    retainPublishedGeneration() {},
    retire() {},
    suspend: async () => {},
    resumeAfterFailedReload: async () => {},
    getFrontendGeneration: () => ({ javascript: "javascript-one", stylesheet: "stylesheet-one" }),
    subscribe: () => () => {},
    outputDirectoryPath: "C:/workbench-output",
    startWatching: async () => "C:/workbench-output",
  } as unknown as WorkbenchFrontendCompiler;
  const database = {
    databasePath: WorkbenchTemporaryDirectory.resolve("workbench-source-ownership", "app-state.sqlite3"),
    configureDiagnostics() {},
    close: async () => {},
    start: async () => "registration",
  } as unknown as WorkbenchAppStateRepository;
  return new WorkbenchAppRuntime({
    appPort: {
      read: () => ({
        appOrigin: "http://127.0.0.1:43210",
        currentPort: 43_210,
        editable: true,
        source: "random",
      }),
      update: async () => ({
        appOrigin: "http://127.0.0.1:43210",
        currentPort: 43_210,
        editable: true,
        source: "setting",
      }),
    },
    createCompiler: () => compiler,
    createDatabase: () => database,
    daemonEndpointPath: WorkbenchTemporaryDirectory.resolve("workbench-source-ownership", "daemon", "runtime.json"),
    logger: new WorkbenchProcessLogger({ color: false, writeError: () => {}, writeOutput: () => {} }),
    outputDirectoryPath: "C:/workbench-output",
    repositoryRootPath: path.resolve(appDirectoryPath, ".."),
  });
}

test("compiler replacement commits before its first build completes", async () => {
  let release!: () => void;
  const buildGate = new Promise<void>(resolve => { release = resolve; });
  let builds = 0;
  const compiler = {
    retainPublishedGeneration() {},
    startWatching: async () => { builds++; await buildGate; return "output"; },
    retire() {},
    close: async () => {},
    shutdown: async () => {},
  } as unknown as WorkbenchFrontendCompiler;
  const logger = new WorkbenchProcessLogger({ color: false, writeError() {}, writeOutput() {} });
  const instance = AppCompilerNode.create({ createCompiler: () => compiler } as unknown as AppProcessContext, {
    get: key => key === "logger" ? logger : { readGlobalPreference: () => false },
    handoffState: { generation: { javascript: "old-js", stylesheet: "old-css" } },
    mode: "replacement",
  } as ReloadableNodeBuild<AppRuntimeObjects>);
  const preparing = instance.start();
  try {
    assert.equal(builds, 0, "a private candidate must not start the replacement build");
    await preparing;
    instance.afterCommit?.();
    assert.equal(builds, 1);
  } finally {
    release();
    await preparing;
    await instance.dispose();
  }
});

test("compiler source changes require only its reloadable node", () => {
  const target = runtime();
  assert.deepEqual(target.getReloadScopesForPaths(["app/server/WorkbenchFrontendCompiler.ts"]), ["client:compiler"]);
  assert.deepEqual(target.getReloadScopesForPaths(["app/server/variant-group-source.ts"]), ["client:compiler"]);
});

test("separates reloadable imports, stable process imports and external build inputs", () => {
  const target = runtime();
  const owners = (path: string) => target.getReloadScopesForPaths([path]).sort();
  for (const [file, owner] of [
    ["app/server/state/WorkbenchAppStateRepository.ts", "client:database"],
    ["app/server/state/WorkbenchAppStateController.ts", "client:state"],
    ["shared/state/workbench-app-state-schema.ts", "client:database"],
    ["shared/state/workbench-app-state-releases.ts", "client:database"],
    ["app/server/workspace/WorkbenchWorkspaceController.ts", "client:workspace"],
    ["shared/http/workbench-app-port.ts", "client:http"],
    ["shared/http/workbench-app-settings.ts", "client:http"],
  ]) {
    const scopes = owners(file!);
    assert.ok(scopes.includes(owner!));
    assert.equal(scopes.includes("client:process"), false, `${file} must remain reloadable`);
  }
  assert.deepEqual(owners("app/server/runtime/WorkbenchAppHttpRouter.ts"), ["client:http"]);
  assert.deepEqual(owners("app/server/runtime/workbench-app-runtime-snapshot.ts"), ["client:process"]);
  assert.deepEqual(owners("app/server/WorkbenchFrontendCompiler.ts"), ["client:compiler"]);
  assert.deepEqual(owners("app/client/tailwind.css"), []);
  assert.deepEqual(owners("app/server/runtime/AppHttpNode.ts"), ["client:http", "client:topology"]);
  assert.deepEqual(owners("app/server/index.ts"), ["client:process"]);
  assert.deepEqual(owners("app/server/app-command-line.ts"), ["client:process"]);
  assert.deepEqual(owners("app/package.json"), ["client:process"]);
  assert.deepEqual(owners("app/tsconfig.json"), ["client:process"]);
  assert.deepEqual(owners("package.json"), ["client:process"]);
  assert.deepEqual(owners("package/package.json"), []);
  assert.deepEqual(owners("unrelated/package.json"), []);
  assert.deepEqual(owners("shared/http/StaticHttpRequestController.ts"), ["client:http"]);
  assert.deepEqual(owners("shared/http/HttpServer.ts"), ["client:process"]);
  assert.ok(owners("shared/workbench-data-root.ts").includes("client:process"));
  assert.deepEqual(owners("app/server/workbench-runtime-root.ts"), ["client:compiler", "client:process"]);
  assert.equal(owners("shared/reload/ReloadableNodeHost.ts").includes("client:process"), true);
  assert.deepEqual(owners("shared/package.json"), ["client:process"]);
  assert.deepEqual(owners("app/tray/src/main.rs"), ["client:process"]);
  assert.deepEqual(owners("app/tray/bin/windows-x64/workbench-tray.exe"), ["client:process"]);
  assert.deepEqual(owners("app/tray/target/release/workbench-tray.exe"), []);
});

test("reloads the database with a fresh repository constructor and no process restart", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-app-runtime-reload-");
  const rootPath = temporary.path;
  context.after(async () => await temporary.dispose());
  const outputDirectoryPath = path.join(rootPath, "output");
  const databasePath = path.join(rootPath, "app-state.sqlite3");
  await Promise.all(["app", "shared"].map(async (directory) => {
    await mkdir(path.join(rootPath, directory), { recursive: true });
  }));
  await mkdir(outputDirectoryPath, { recursive: true });
  await writeFile(path.join(rootPath, "README.md"), "reload fixture\n", "utf8");
  await execFileAsync("git", ["init", "-q"], { cwd: rootPath });
  await execFileAsync("git", ["config", "user.email", "workbench-tests@example.invalid"], { cwd: rootPath });
  await execFileAsync("git", ["config", "user.name", "Workbench Tests"], { cwd: rootPath });
  await execFileAsync("git", ["add", "README.md"], { cwd: rootPath });
  await execFileAsync("git", ["commit", "-q", "-m", "fixture"], { cwd: rootPath });

  const constructors: Array<typeof WorkbenchAppStateRepository> = [];
  const compilerModes: boolean[] = [];
  const databaseEvents: string[] = [];
  const replacementStart = Promise.withResolvers<void>();
  const resumeReplacement = Promise.withResolvers<void>();
  let reloadLine = "";
  let resolveReload!: () => void;
  let rejectReload!: (error: Error) => void;
  const reloaded = new Promise<void>((resolve, reject) => {
    resolveReload = resolve;
    rejectReload = reject;
  });
  const daemonId = randomUUID();
  const target = new WorkbenchAppRuntime({
    appPort: {
      read: () => ({
        appOrigin: "http://127.0.0.1:43210",
        currentPort: 43_210,
        editable: true,
        source: "random",
      }),
      update: async () => ({
        appOrigin: "http://127.0.0.1:43210",
        currentPort: 43_210,
        editable: true,
        source: "setting",
      }),
    },
    createCompiler: (_logger, readReactDevelopmentMode) => {
      return {
        close: async () => {},
        shutdown: async () => {},
        retainPublishedGeneration() {},
        retire() {},
        suspend: async () => {},
        resumeAfterFailedReload: async () => {},
        getFrontendGeneration: () => ({ javascript: "javascript-one", stylesheet: "stylesheet-one" }),
        subscribe: () => () => {},
        outputDirectoryPath,
        startWatching: async () => {
          compilerModes.push(readReactDevelopmentMode());
          return outputDirectoryPath;
        },
      } as unknown as WorkbenchFrontendCompiler;
    },
    createDatabase: (Repository) => {
      constructors.push(Repository);
      const generation = constructors.length;
      const repository = new Repository({ databasePath });
      const close = repository.close.bind(repository);
      const start = repository.start.bind(repository);
      repository.close = () => {
        databaseEvents.push(`close:${generation}`);
        return close();
      };
      repository.start = async () => {
        databaseEvents.push(`start:${generation}`);
        if (generation === 2) {
          replacementStart.resolve();
          await resumeReplacement.promise;
        }
        return await start();
      };
      return repository;
    },
    createNetwork: options => new WorkbenchNetworkController({
      ...options,
      ensure: async () => {},
      wakeLocal: false,
      createClient: () => ({
        start: async () => {},
        reconnect: async () => {},
        close: async () => {},
        request: async () => ({ kind: "ok", id: "fixture" }),
        subscribe: () => () => {},
        getSnapshot: () => ({
          phase: "ready",
          generation: 1,
          failure: null,
          snapshot: {
            identity: { protocol: 1, daemonId, hostname: "fixture", state: "sleeping", wakeEnabled: false },
            failure: null, daemonOrigin: null, discovery: { refreshing: false, peers: [] },
            network: {
              configuration: { hostServe: { enabled: false, port: 8080 }, privateAccess: null, members: [] },
              runtime: {
                hostServe: { phase: "off", message: null, url: null },
                privateAccess: {
                  phase: "off", message: null, url: null, hostname: null, loginUrl: null, nodeId: null,
                  keyFingerprint: null, addresses: [], rootCertificate: null, rootFingerprint: null,
                  certificateExpiresAt: null, pending: [],
                },
              },
              executable: { available: false, message: null }, hostPlatform: process.platform,
              busy: false, failure: null, localUrl: null, change: null,
            },
          },
        }),
      }),
    }),
    daemonEndpointPath: path.join(rootPath, "daemon", "runtime.json"),
    logger: new WorkbenchProcessLogger({
      color: false,
      writeError: (line) => {
        if (line.includes("RELOAD app reload failed")) rejectReload(new Error(line.trim()));
      },
      writeOutput: (line) => {
        if (!line.includes("RELOAD app nodes reloaded")) return;
        reloadLine = line;
        resolveReload();
      },
    }),
    outputDirectoryPath,
    repositoryRootPath: rootPath,
  });

  let started = false;
  let frontend: WorkbenchFrontendServer | null = null;
  let appSocket: WebSocket | null = null;
  let replacementAppSocket: WebSocket | null = null;
  try {
    await target.start();
    started = true;
    frontend = new WorkbenchFrontendServer({
      hostname: "127.0.0.1",
      requests: {
        handleRequest: (request, response) => target.handleRequest(request, response),
        handleUpgrade: (request, socket, head) => target.handleUpgrade(request, socket, head),
      },
    });
    const address = await frontend.start();
    appSocket = new WebSocket(
      `${address.url.replace(/^http/u, "ws")}/api/workbench-network/socket`,
      { origin: address.url },
    );
    await once(appSocket, "open");
    const runtime = await observeWorkspace(appSocket, 1, { kind: "runtime" });
    assert.ok(runtime.kind === "runtime" && runtime.data);
    assert.deepEqual(runtime.data.frontendGeneration, { javascript: "javascript-one", stylesheet: "stylesheet-one" });
    const browserStateId = randomUUID();
    const initial = await observeWorkspace(appSocket, 3, { kind: "appState", browserStateId });
    assert.ok(initial.kind === "appState" && initial.data);
    const projectsObserved = nextSocketFrame(appSocket, frame => frame.id === 7);
    appSocket.send(JSON.stringify({ id: 7, method: "workspace/observe", params: {
      subscriptionId: randomUUID(), generation: 1, query: { kind: "projects" },
    } }));
    assert.equal((await projectsObserved).error, undefined);
    const state = initial.data;
    let noticed: WorkspaceObservation = initial;
    const stateNotice = nextSocketFrame(appSocket, frame => {
      if (frame.kind !== "workspaceDelta") return false;
      const delta = WorkspaceObservationDeltaSchema.parse(frame.delta);
      if (delta.subscriptionId !== initial.subscriptionId) return false;
      const held = { wire: noticed, view: noticed };
      noticed = { ...applyObservationDelta(held, delta.delta, workspaceObservationShape(noticed.kind)).view, revision: delta.revision };
      return noticed.kind === "appState" && (noticed.data?.revision ?? 0) > state.revision;
    });
    const savedDraft = nextSocketFrame(appSocket, frame => frame.id === 4);
    appSocket.send(JSON.stringify({ id: 4, method: "app/state/mutate", params: {
      browserStateId,
      mutation: { action: "put", record: {
        kind: "composerDraft", daemonRegistrationId: state.daemonRegistrationId,
        projectId: "workbench", threadId: "draft",
        value: { attachments: [], text: "saved through app RPC", updatedAt: 1 },
      } },
    } }));
    const saveResult = (await savedDraft).result as { revision: number };
    assert.ok(saveResult.revision > state.revision);
    await stateNotice;
    const noticedState = noticed;
    assert.equal(noticedState.kind === "appState" && noticedState.data?.revision, saveResult.revision);
    await target.writeAppPort(43_211);

    const settingsResponse = nextSocketFrame(appSocket, frame => frame.id === 5);
    appSocket.send(JSON.stringify({ id: 5, method: "app/settings/update", params: { reactDevelopmentMode: true } }));
    assert.equal((await settingsResponse).error, undefined);

    const request = localRequest([JSON.stringify({ scopes: ["client:database"] })]);
    request.method = "POST";
    request.url = "/api/workbench-app-runtime";
    const response = new TestResponse();
    const appClosed = once(appSocket, "close");
    await target.handleRequest(request, response as unknown as import("node:http").ServerResponse);
    assert.equal(response.statusCode, 202);
    await replacementStart.promise;
    appSocket.terminate();
    await appClosed;
    resumeReplacement.resolve();
    await reloaded;

    assert.equal(constructors.length, 2);
    assert.deepEqual(compilerModes, [false, false]);
    assert.notEqual(constructors[0], constructors[1]);
    assert.deepEqual(databaseEvents, ["start:1", "close:1", "start:2"]);
    assert.equal(target.readAppPort(), 43_211);
    assert.match(reloadLine, /client:database/u);
    assert.match(reloadLine, /client:state/u);
    assert.match(reloadLine, /client:compiler/u);
    assert.match(reloadLine, /client:http/u);
    assert.doesNotMatch(reloadLine, /client:process/u);
    replacementAppSocket = new WebSocket(
      `${address.url.replace(/^http/u, "ws")}/api/workbench-network/socket`,
      { origin: address.url },
    );
    await once(replacementAppSocket, "open");
    const retained = await observeWorkspace(replacementAppSocket, 2, { kind: "appState", browserStateId });
    assert.ok(retained.kind === "appState" && retained.data);
    assert.equal(retained.data.rows.composerDrafts[0]?.text, "saved through app RPC");
    const restoreResponse = nextSocketFrame(replacementAppSocket, frame => frame.id === 6);
    replacementAppSocket.send(JSON.stringify({ id: 6, method: "app/settings/update", params: { reactDevelopmentMode: false } }));
    assert.equal((await restoreResponse).error, undefined);
  } finally {
    resumeReplacement.resolve();
    if (started) await target.close();
    appSocket?.terminate();
    replacementAppSocket?.terminate();
    await frontend?.close();
  }
});
