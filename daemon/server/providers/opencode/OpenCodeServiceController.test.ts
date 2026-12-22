/* No production exports. Tests protect dedicated service ownership, companion readiness, live-only config reloads, and model warming. */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import path from "node:path";
import test from "node:test";
import type { EnsureOptions } from "@opencode/client/service";
import OpenCodeServiceController from "./OpenCodeServiceController";

const testRuntime = () => ({ executable: "/runtime/bin/opencode", version: "2.0.9" });

const modelApi = {
  list: async () => ({ data: [{ id: "ready" }] }),
  default: async () => ({ data: null }),
};

/** A service running no sessions, so stopping it has nothing to interrupt. */
const idleSessions = { active: async () => ({}) };

test("a failed stop retains service ownership for the next cleanup attempt", async () => {
  let stops = 0;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => {},
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => ({
      model: modelApi,
      plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
    }) as never,
    stopService: async () => { if (++stops === 1) throw new Error("stop failed"); },
  });
  try {
    await controller.acquire();
    await assert.rejects(controller.suspend(), /stop failed/u);
    assert.equal(await controller.suspend(), true);
    assert.equal(stops, 2);
  } finally { await controller.dispose(); }
});

function sessionClient(order: string[], wait: (sessionID: string, signal?: AbortSignal) => Promise<void>) {
  return {
    model: modelApi,
    plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) },
    session: {
      active: async () => ({ first: {}, second: {} }),
      interrupt: async ({ sessionID }: { sessionID: string }) => { order.push(`interrupt ${sessionID}`); return { interrupted: true }; },
      wait: async ({ sessionID }: { sessionID: string }, options?: { signal?: AbortSignal }) => {
        await wait(sessionID, options?.signal);
        order.push(`idle ${sessionID}`);
      },
    },
  };
}

test("stopping an owned service first interrupts and settles its running sessions, so OpenCode has none to resume", async () => {
  const order: string[] = [];
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => {},
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => sessionClient(order, async () => {}) as never,
    stopService: async () => { order.push("stop"); },
  });
  await controller.acquire();
  assert.equal(await controller.suspend(), true);
  assert.deepEqual(order.slice(-1), ["stop"]);
  assert.deepEqual(order.slice(0, -1).sort(), ["idle first", "idle second", "interrupt first", "interrupt second"]);
  for (const sessionID of ["first", "second"]) {
    assert.ok(order.indexOf(`interrupt ${sessionID}`) < order.indexOf(`idle ${sessionID}`));
  }
  await controller.dispose();
});

test("a session that never settles still lets the service stop", async () => {
  const order: string[] = [];
  const logs: string[] = [];
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => {},
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => sessionClient(order, async (sessionID, signal) => {
      if (sessionID === "first") return;
      await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }) as never,
    stopService: async () => { order.push("stop"); },
    createStopSettleSignal: () => AbortSignal.abort(new Error("settle window elapsed")),
    log: entry => logs.push(plainProcessLog(entry)),
  });
  await controller.acquire();
  assert.equal(await controller.suspend(), true);
  assert.deepEqual(order.slice(-1), ["stop"]);
  assert.ok(logs.some(line => /session interruption before stop/u.test(line)));
  await controller.dispose();
});

test("a config reload reaches only a live service and never starts one", async () => {
  let ensures = 0;
  let reloads = 0;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => {},
    ensureService: async () => { ensures++; return { url: "http://127.0.0.1:4096" }; },
    createClient: () => ({
      model: modelApi,
      plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
      location: { reload: async () => { reloads++; } },
    }) as never,
    stopService: async () => {},
    log: () => {},
  });
  try {
    await controller.reloadConfiguration();
    assert.deepEqual({ ensures, reloads }, { ensures: 0, reloads: 0 });
    const client = await controller.acquire();
    await controller.reloadConfiguration();
    assert.equal(reloads, 1);
    controller.markUnreachable(client);
    await controller.reloadConfiguration();
    assert.deepEqual({ ensures, reloads }, { ensures: 1, reloads: 1 });
  } finally { await controller.dispose(); }
});

test("overlapping suspension and disposal share the same service stop", async () => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  let stops = 0;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => {},
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => ({
      model: modelApi,
      plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
    }) as never,
    stopService: async () => {
      if (++stops > 1) throw new Error("duplicate stop");
      enter();
      await released;
    },
  });
  await controller.acquire();
  const suspending = controller.suspend();
  await entered;
  const closing = Promise.all([suspending, controller.dispose()]);
  release();
  await closing;
  assert.equal(stops, 1);
});

test("coalesces acquisition through the dedicated Workbench OpenCode service", async () => {
  let ensures = 0;
  let creates = 0;
  let stops = 0;
  let ensureOptions: EnsureOptions | undefined;
  const client = {
    model: modelApi,
    session: idleSessions,
    plugin: {
      list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }),
    },
  };
  const endpoint = { url: "http://127.0.0.1:4096" };
  const dataRoot = path.resolve("workbench-opencode-service-test");
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    environment: {
      WORKBENCH_DATA_ROOT: dataRoot,
      XDG_DATA_HOME: "user-data",
      XDG_CONFIG_HOME: "user-config",
    },
    prepareServiceDirectory: async () => undefined,
    ensureService: async options => {
      ensures++;
      ensureOptions = options;
      await Promise.resolve();
      return endpoint;
    },
    createClient: value => {
      creates++;
      assert.equal(value, endpoint);
      return client as never;
    },
    stopService: async options => {
      stops++;
      assert.deepEqual(options, {
        file: path.join(dataRoot, "daemon", "providers", "opencode", "state", "opencode", "service.json"),
        pty: "handoff",
      });
    },
  });

  const [first, second] = await Promise.all([controller.acquire(), controller.acquire()]);
  assert.equal(first, client);
  assert.equal(second, client);
  assert.equal(ensures, 1);
  assert.equal(creates, 1);
  assert.deepEqual(ensureOptions?.command, ["/runtime/bin/opencode", "serve", "--service", "--port", "0"]);
  assert.equal(
    ensureOptions?.file,
    path.join(dataRoot, "daemon", "providers", "opencode", "state", "opencode", "service.json"),
  );
  assert.equal(
    ensureOptions?.env?.XDG_STATE_HOME,
    path.join(dataRoot, "daemon", "providers", "opencode", "state"),
  );
  assert.equal(ensureOptions?.env?.XDG_DATA_HOME, undefined);
  assert.equal(ensureOptions?.env?.XDG_CONFIG_HOME, undefined);
  const config = JSON.parse(ensureOptions?.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    $schema?: string;
    plugins?: string[];
  };
  assert.equal(config.$schema, "https://opencode.ai/config.json");
  assert.equal(config.plugins?.length, 1);
  const pluginSource = config.plugins?.[0] ?? "";
  assert.equal(path.isAbsolute(pluginSource), true);
  assert.equal(path.basename(pluginSource), "workbench-plugin");
  assert.equal(path.extname(pluginSource), "");
  assert.ok(ensureOptions?.env?.WORKBENCH_DATA_ROOT);
  assert.equal(typeof ensureOptions?.version, "function");
  if (typeof ensureOptions?.version === "function") {
    // Only the pinned build may keep serving; any other running version gets replaced.
    assert.equal(ensureOptions.version("2.0.9"), true);
    assert.equal(ensureOptions.version("2.0.8"), false);
  }

  await controller.dispose();
  await controller.dispose();
  assert.equal(stops, 1);
  await assert.rejects(controller.acquire(), /has been disposed/u);
});

test("a missing OpenCode runtime fails acquisition without starting a service", async () => {
  let ensures = 0;
  const controller = new OpenCodeServiceController({
    resolveRuntime: () => { throw new Error("OpenCode 2.0.9 isn't installed on this daemon."); },
    prepareServiceDirectory: async () => {},
    ensureService: async () => { ensures++; return { url: "http://127.0.0.1:4096" }; },
    stopService: async () => {},
  });
  try {
    await assert.rejects(controller.acquire(), /isn't installed/u);
    assert.equal(ensures, 0);
  } finally { await controller.dispose(); }
});

test("allows failed dedicated-service acquisition to be retried", async () => {
  let attempts = 0;
  const client = {
    model: modelApi,
    session: idleSessions,
    plugin: {
      list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }),
    },
  };
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => {
      if (++attempts === 1) throw new Error("service failed");
      return { url: "http://127.0.0.1:4096" };
    },
    createClient: () => client as never,
    stopService: async () => undefined,
  });

  await assert.rejects(controller.acquire(), /service failed/u);
  assert.equal(await controller.acquire(), client);
  assert.equal(attempts, 2);
  await controller.dispose();
});

test("suspends active service ownership and refuses acquisition until resumed", async () => {
  let ensures = 0;
  let stops = 0;
  const clients = [1, 2].map(id => ({
    id,
    model: modelApi,
    session: idleSessions,
    plugin: {
      list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }),
    },
  }));
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => {
      ensures++;
      return { url: `http://127.0.0.1:${4_095 + ensures}` };
    },
    createClient: () => clients[ensures - 1] as never,
    stopService: async () => { stops++; },
  });

  assert.equal(await controller.suspend(), false);
  assert.equal(ensures, 0);
  assert.equal(stops, 0);
  controller.resume();

  assert.equal(await controller.acquire(), clients[0]);
  assert.equal(await controller.suspend(), true);
  assert.equal(stops, 1);
  // A replaced generation must not re-own the shared service, or its disposal would stop its successor's.
  await assert.rejects(controller.acquire(), /suspended for replacement/u);
  assert.equal(ensures, 1);
  controller.resume();
  assert.equal(await controller.acquire(), clients[1]);
  assert.equal(ensures, 2);

  await controller.dispose();
  assert.equal(stops, 2);
  await assert.rejects(controller.acquire(), /has been disposed/u);
});

test("an unreachable service is logged once and replaced on the next acquisition, ignoring stale reports", async () => {
  let ensures = 0;
  const logs: string[] = [];
  const clients = [1, 2].map(id => ({
    id,
    model: modelApi,
    plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
  }));
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: `http://127.0.0.1:${4_095 + ++ensures}` }),
    createClient: () => clients[ensures - 1] as never,
    stopService: async () => undefined,
    log: entry => logs.push(plainProcessLog(entry)),
  });
  try {
    const first = await controller.acquire();
    assert.equal(await controller.acquire(), first);
    controller.markUnreachable(first);
    const second = await controller.acquire();
    assert.equal(second, clients[1]);
    controller.markUnreachable(first);
    assert.equal(await controller.acquire(), second);
    assert.equal(ensures, 2);
    assert.equal(logs.filter(line => /service lost/u.test(line)).length, 1);
  } finally { await controller.dispose(); }
});

test("coalesces model catalogues by directory and invalidates provider changes", async () => {
  let lists = 0;
  const client = {
    plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
    model: {
      list: async () => {
        lists++;
        return { data: [{ id: `model-${lists}` }] };
      },
      default: async () => ({ data: null }),
    },
  };
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => client as never,
    stopService: async () => undefined,
  });
  try {
    const [first, second] = await Promise.all([
      controller.readModelCatalog("C:/repo"),
      controller.readModelCatalog("C:/repo"),
    ]);
    assert.equal(first, second);
    assert.equal(lists, 2);
    controller.invalidateModelCatalogs();
    assert.equal((await controller.readModelCatalog("C:/repo")).models[0]?.id, "model-3");
  } finally {
    await controller.dispose();
  }
});

test("explicit model refresh replaces a ready catalogue and shares the next native read", async () => {
  let lists = 0;
  const next = Promise.withResolvers<{ data: Array<{ id: string }> }>();
  const client = {
    plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
    model: {
      list: async () => ++lists === 1 ? { data: [{ id: "old" }] } : next.promise,
      default: async () => ({ data: null }),
    },
  };
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => client as never,
    stopService: async () => undefined,
  });
  try {
    assert.equal((await controller.readModelCatalog()).models[0]?.id, "old");
    const first = controller.readModelCatalog(undefined, { forceRefresh: true });
    const second = controller.readModelCatalog(undefined, { forceRefresh: true });
    next.resolve({ data: [{ id: "new" }] });
    assert.deepEqual((await Promise.all([first, second])).map(catalog => catalog.models[0]?.id), ["new", "new"]);
    assert.equal((await controller.readModelCatalog()).models[0]?.id, "new");
    assert.equal(lists, 2);
  } finally {
    await controller.dispose();
  }
});

test("service acquisition warms models before a picker asks, and an empty warm result is reread", async () => {
  const first = Promise.withResolvers<{ data: Array<{ id: string }> }>();
  let lists = 0;
  const client = {
    plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
    model: {
      list: async () => ++lists === 1 ? first.promise : { data: [{ id: "ready" }] },
      default: async () => ({ data: null }),
    },
  };
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => client as never,
    stopService: async () => undefined,
  });
  try {
    await controller.acquire();
    assert.equal(lists, 1);
    first.resolve({ data: [] });
    assert.equal((await controller.readModelCatalog()).models[0]?.id, "ready");
    assert.equal(lists, 2);
  } finally { await controller.dispose(); }
});

test("a failed background model warmup warns without losing the live service or a later read", async () => {
  const warning = Promise.withResolvers<string>();
  let lists = 0;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => ({
      plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
      model: {
        list: async () => {
          if (++lists === 1) throw new Error("private credential value");
          return { data: [{ id: "ready" }] };
        },
        default: async () => ({ data: null }),
      },
    } as never),
    stopService: async () => undefined,
    log: entry => warning.resolve(plainProcessLog(entry)),
  });
  try {
    await controller.acquire();
    assert.match(await warning.promise, /model catalogue warmup failed/u);
    assert.doesNotMatch(await warning.promise, /private credential value/u);
    assert.equal((await controller.readModelCatalog()).models[0]?.id, "ready");
  } finally { await controller.dispose(); }
});

test("stops a dedicated service that fails after its process starts", async () => {
  let stops = 0;
  const dataRoot = path.resolve("workbench-opencode-failed-start-test");
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    environment: {
      WORKBENCH_DATA_ROOT: dataRoot,
    },
    prepareServiceDirectory: async () => undefined,
    ensureService: async options => {
      options?.onStart?.("missing");
      throw new Error("service readiness failed");
    },
    stopService: async options => {
      stops++;
      assert.deepEqual(options, {
        file: path.join(dataRoot, "daemon", "providers", "opencode", "state", "opencode", "service.json"),
        pty: "handoff",
      });
    },
  });

  await assert.rejects(controller.acquire(), /service readiness failed/u);
  assert.equal(stops, 1);
});

test("preserves existing inline OpenCode config while adding the companion", async () => {
  let ensureOptions: EnsureOptions | undefined;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    environment: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "existing/model",
        plugins: ["file:///existing-plugin.ts"],
      }),
    },
    ensureService: async options => {
      ensureOptions = options;
      return { url: "http://127.0.0.1:4096" };
    },
    createClient: () => ({
      model: modelApi,
      session: idleSessions,
      plugin: {
        list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }),
      },
    } as never),
    stopService: async () => undefined,
  });

  await controller.acquire();
  const config = JSON.parse(ensureOptions?.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    model?: string;
    plugins?: string[];
  };
  assert.equal(config.model, "existing/model");
  assert.equal(config.plugins?.[0], "file:///existing-plugin.ts");
  assert.equal(path.basename(config.plugins?.[1] ?? ""), "workbench-plugin");
  await controller.dispose();
});

test("raises OpenCode's tool output cut unless the user's inline config already chose a limit", async () => {
  const toolOutput = async (inline: object) => {
    let ensureOptions: EnsureOptions | undefined;
    const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
      prepareServiceDirectory: async () => undefined,
      environment: { OPENCODE_CONFIG_CONTENT: JSON.stringify(inline) },
      ensureService: async options => {
        ensureOptions = options;
        return { url: "http://127.0.0.1:4096" };
      },
      createClient: () => ({
        model: modelApi,
        plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
      } as never),
      stopService: async () => undefined,
    });
    await controller.acquire();
    await controller.dispose();
    return (JSON.parse(ensureOptions?.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as { tool_output?: { max_bytes?: number; max_lines?: number } }).tool_output;
  };
  const raised = await toolOutput({});
  assert.ok(raised?.max_bytes && raised.max_bytes > 50 * 1024);
  assert.deepEqual(await toolOutput({ tool_output: { max_lines: 10 } }), { max_lines: 10 });
});

test("layers Workbench's generated provider config over the user's, unless the user already chose an explicit config file", async () => {
  const launch = async (environment: NodeJS.ProcessEnv) => {
    let ensureOptions: EnsureOptions | undefined;
    const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
      prepareServiceDirectory: async () => undefined,
      environment,
      ensureService: async options => {
        ensureOptions = options;
        return { url: "http://127.0.0.1:4096" };
      },
      createClient: () => ({
        model: modelApi,
        plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
      } as never),
      stopService: async () => undefined,
    });
    await controller.acquire();
    await controller.dispose();
    return { env: ensureOptions?.env, config: controller.workbenchConfig };
  };
  const dataRoot = path.resolve("workbench-opencode-config-test");
  const owned = await launch({ WORKBENCH_DATA_ROOT: dataRoot });
  assert.deepEqual(owned.config, { file: path.join(dataRoot, "daemon", "providers", "opencode", "workbench-opencode.json") });
  assert.equal(owned.env?.OPENCODE_CONFIG, path.join(dataRoot, "daemon", "providers", "opencode", "workbench-opencode.json"));
  const user = await launch({ WORKBENCH_DATA_ROOT: dataRoot, OPENCODE_CONFIG: "/home/me/team-opencode.json" });
  assert.equal(user.env?.OPENCODE_CONFIG, undefined);
  assert.equal("blocked" in user.config, true);
});

test("stops a dedicated service that did not load the Workbench companion", async () => {
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => ({
      plugin: {
        list: async () => ({
          data: [{
            id: "workbench",
            source: { type: "local", path: "plugin.ts" },
            features: {},
            state: { status: "failed", error: "load failed" },
          }],
        }),
      },
    } as never),
    stopService: async () => undefined,
  });

  await assert.rejects(controller.acquire(), /companion did not load/iu);
  await controller.dispose();
});

test("waits for configured companion readiness instead of sampling plugin state once", async () => {
  let reads = 0;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    pluginSource: "file:///workbench-plugin.ts",
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => ({
      model: modelApi,
      session: idleSessions,
      config: {
        get: async () => [{
          type: "document",
          info: { plugins: ["file:///workbench-plugin.ts"] },
        }],
      },
      event: {
        subscribe: async function* () {
          yield { type: "plugin.updated" };
        },
      },
      plugin: {
        list: async () => ({
          data: ++reads < 3 ? [] : [{
            id: "workbench",
            source: { type: "local", path: "workbench-plugin.ts" },
            features: { server: true },
            state: { status: "active" },
          }],
        }),
      },
    } as never),
    stopService: async () => undefined,
  });

  await controller.acquire();
  assert.equal(reads, 3);
  await controller.dispose();
});

test("warns when companion configuration inspection fails but plugin readiness recovers", async () => {
  const warnings: string[] = [];
  let reads = 0;
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    pluginSource: "file:///workbench-plugin.ts",
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => ({ url: "http://127.0.0.1:4096" }),
    createClient: () => ({
      model: modelApi,
      session: idleSessions,
      config: {
        get: async () => { throw new Error("config unavailable"); },
      },
      event: {
        subscribe: async function* () {
          yield { type: "plugin.updated" };
        },
      },
      plugin: {
        list: async () => ({
          data: ++reads < 3 ? [] : [{
            id: "workbench",
            source: { type: "local", path: "workbench-plugin.ts" },
            features: { server: true },
            state: { status: "active" },
          }],
        }),
      },
    } as never),
    stopService: async () => undefined,
    log: entry => warnings.push(plainProcessLog(entry)),
  });

  await controller.acquire();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /companion configuration inspection failed\n.*config unavailable/u);
  await controller.dispose();
});

test("aborts acquisition and disposes without waiting for service discovery", async () => {
  let settle!: (value: { url: string }) => void;
  const pending = new Promise<{ url: string }>(resolve => {
    settle = resolve;
  });
  const controller = new OpenCodeServiceController({ resolveRuntime: testRuntime,
    prepareServiceDirectory: async () => undefined,
    ensureService: async () => await pending,
    createClient: () => ({
      model: modelApi,
      plugin: { list: async () => ({ data: [{ id: "workbench", state: { status: "active" } }] }) }, session: idleSessions,
    } as never),
    stopService: async () => undefined,
  });
  const lifetime = new AbortController();
  const acquiring = controller.acquire(lifetime.signal);
  lifetime.abort(new Error("bridge disposed"));
  await assert.rejects(acquiring, /bridge disposed/u);
  await controller.dispose();
  settle({ url: "http://127.0.0.1:4096" });
  await assert.rejects(controller.acquire(), /has been disposed/u);
});
