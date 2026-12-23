/*
 * Exports:
 * - No production exports; Node tests cover Workbench's Browse driver boundary.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import {
  extractSnapshotSubtree,
  formatRuntimeException,
  patchBrowseDriverCommandSchema,
  patchBrowseDriverExtensions,
} from "./browse-driver-extensions.mjs";

interface CdpCall {
  method: string;
  params: Record<string, unknown>;
}

function createTouchManager(failOnTouchMove = false) {
  const cdpCalls: CdpCall[] = [];
  class FakeManager {
    async activePage() {
      return {
        sendCDP: async (method: string, params: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (failOnTouchMove && method === "Input.dispatchTouchEvent" && params.type === "touchMove") {
            throw new Error("touch move failed");
          }
          return {};
        },
      };
    }
    async close() {}
    async execute(command: string, _params?: object) {
      return { command };
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  return { cdpCalls, manager: new FakeManager() };
}

function touchEvents(cdpCalls: CdpCall[]) {
  return cdpCalls
    .filter(({ method }) => method === "Input.dispatchTouchEvent")
    .map(({ params }) => params);
}

test("admits Workbench commands through the upstream closed command schema", () => {
  const DriverCommandNameSchema = z.enum(["open"]);
  patchBrowseDriverCommandSchema({ DriverCommandNameSchema });
  assert.equal(DriverCommandNameSchema.parse("workbench.initScript"), "workbench.initScript");
  assert.throws(() => DriverCommandNameSchema.parse("workbench.notReal"));
});

test("emulates prefers-color-scheme and clears the override", async () => {
  const DriverCommandNameSchema = z.enum(["open"]);
  patchBrowseDriverCommandSchema({ DriverCommandNameSchema });
  assert.equal(DriverCommandNameSchema.parse("workbench.emulateColorScheme"), "workbench.emulateColorScheme");

  const { cdpCalls, manager } = createTouchManager();
  assert.deepEqual(await manager.execute("workbench.emulateColorScheme", { scheme: "dark" }), { colorScheme: "dark" });
  assert.deepEqual(await manager.execute("workbench.emulateColorScheme", { scheme: "clear" }), { colorScheme: "clear" });
  assert.deepEqual(cdpCalls, [
    { method: "Emulation.setEmulatedMedia", params: { features: [{ name: "prefers-color-scheme", value: "dark" }] } },
    { method: "Emulation.setEmulatedMedia", params: { features: [{ name: "prefers-color-scheme", value: "" }] } },
  ]);
});

test("extracts one snapshot subtree without retaining siblings", () => {
  const tree = [
    "- document",
    "  - navigation [0-1]",
    "    - link \"home\" [0-2]",
    "  - main [0-3]",
    "    - button \"save\" [0-4]",
  ].join("\n");
  assert.equal(extractSnapshotSubtree(tree, "0-1"), [
    "- navigation [0-1]",
    "  - link \"home\" [0-2]",
  ].join("\n"));
});

test("prefers actionable page exception detail over generic uncaught text", () => {
  assert.equal(formatRuntimeException({
    exception: { description: "ReferenceError: navigation is not defined\n  at <anonymous>:1:1" },
    text: "Uncaught",
  }), "ReferenceError: navigation is not defined\n  at <anonymous>:1:1");
});

function createEvalManager(respond: (expression: string, replMode: boolean) => object) {
  const evaluations: Array<{ expression: string; replMode: boolean }> = [];
  class FakeManager {
    async activePage() {
      return {
        sendCDP: async (_method: string, params: { expression: string; replMode: boolean }) => {
          evaluations.push({ expression: params.expression, replMode: params.replMode });
          return respond(params.expression, params.replMode);
        },
      };
    }
    async close() {}
    async execute(command: string, _params?: object) {
      return { command };
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  return { evaluations, manager: new FakeManager() };
}

test("returns the script completion value from one REPL evaluation", async () => {
  const { evaluations, manager } = createEvalManager(() => ({ result: { value: "a,b" } }));
  assert.deepEqual(await manager.execute("eval", { expression: "const r = ['a', 'b'];\nr.join(',')" }), { result: "a,b" });
  assert.deepEqual(evaluations.map(({ replMode }) => replMode), [true]);
});

test("evaluates sources with a top-level return as an async function body", async () => {
  const { evaluations, manager } = createEvalManager((_expression, replMode) => replMode
    ? { exceptionDetails: { exception: { description: "SyntaxError: Illegal return statement" } } }
    : { result: { value: 2 } });
  assert.deepEqual(await manager.execute("eval", { expression: "const n = 1;\nreturn n + 1;" }), { result: 2 });
  assert.equal(evaluations.length, 2);
  assert.match(evaluations[1]?.expression ?? "", /^\(async \(\) => \{\nconst n = 1;\nreturn n \+ 1;\n\}\)\(\)$/u);
});

test("surfaces page exceptions without re-evaluating", async () => {
  const { evaluations, manager } = createEvalManager(() => ({
    exceptionDetails: { exception: { description: "ReferenceError: missing is not defined" } },
  }));
  await assert.rejects(manager.execute("eval", { expression: "missing.value" }), /ReferenceError: missing is not defined/u);
  assert.equal(evaluations.length, 1);
});

function createActManager(result: { message?: string; success: boolean }) {
  const keys: string[] = [];
  class FakeManager {
    async activePage() {
      return { keyPress: async (key: string) => { keys.push(key); } };
    }
    async close() {}
    async execute(command: string, _params?: object) {
      return { command };
    }
    resolveSelector(selector: string) {
      return selector;
    }
    async stagehandInstance() {
      return { act: async () => result };
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  return { keys, manager: new FakeManager() };
}

test("fails click and fill when the selector action was not performed", async () => {
  const { keys, manager } = createActManager({ message: "Failed to perform act: no element", success: false });
  await assert.rejects(manager.execute("click", { selector: "Remove example.com" }), /click Remove example\.com failed: Failed to perform act: no element/u);
  await assert.rejects(manager.execute("fill", { pressEnter: true, selector: "#missing", value: "" }), /fill #missing failed/u);
  assert.deepEqual(keys, []);
});

test("reports performed click and fill actions", async () => {
  const { keys, manager } = createActManager({ success: true });
  assert.deepEqual(await manager.execute("click", { selector: "@0-4" }), { clicked: true });
  assert.deepEqual(await manager.execute("fill", { pressEnter: true, selector: "@0-5", value: "" }), { filled: true, pressedEnter: true });
  assert.deepEqual(keys, ["Enter"]);
});

test("types into a target through the selector action and fails when it was not performed", async () => {
  const acts: object[] = [];
  let success = true;
  class FakeManager {
    async activePage() {
      return {};
    }
    async close() {}
    async execute(command: string, _params?: object) {
      return { command };
    }
    resolveSelector(selector: string) {
      return selector;
    }
    async stagehandInstance() {
      return { act: async (request: object) => { acts.push(request); return { success }; } };
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  const manager = new FakeManager();
  assert.deepEqual(await manager.execute("type", { selector: "@0-4", text: "hi" }), { typed: true });
  assert.deepEqual(acts, [{ arguments: ["hi"], description: "type element", method: "type", selector: "@0-4" }]);
  success = false;
  await assert.rejects(manager.execute("type", { selector: "#missing", text: "hi" }), /type #missing failed/u);
  assert.deepEqual(await manager.execute("type", { text: "at focus" }), { command: "type" });
});

function createScreenshotManager(element: { inMainFrame?: boolean; rect?: object | null }) {
  const screenshots: object[] = [];
  const released: string[] = [];
  class FakeManager {
    async activePage() {
      return {
        mainFrame: () => ({
          locator: (selector: string) => ({
            frame: {
              session: {
                send: async (method: string, params: { objectId: string }) => {
                  if (method === "Runtime.releaseObject") released.push(params.objectId);
                  return method === "Runtime.callFunctionOn" ? { result: { value: element.rect } } : {};
                },
              },
            },
            resolveNode: async () => {
              if (element.inMainFrame === false) throw new Error(`Could not find an element for ${selector}`);
              return { objectId: `node:${selector}` };
            },
          }),
        }),
      };
    }
    async close() {}
    async execute(command: string, params?: object) {
      screenshots.push({ command, params });
      return { base64: "AAAA" };
    }
    resolveSelector(selector: string) {
      return selector;
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  return { manager: new FakeManager(), released, screenshots };
}

test("clips a targeted screenshot to the element's document box", async () => {
  const rect = { height: 32, width: 96, x: 10, y: 1_200 };
  const { manager, released, screenshots } = createScreenshotManager({ rect });
  assert.deepEqual(await manager.execute("screenshot", { fullPage: false, target: ".compact", type: "png" }), { base64: "AAAA" });
  assert.deepEqual(screenshots, [{ command: "screenshot", params: { clip: rect, fullPage: false, type: "png" } }]);
  assert.deepEqual(released, ["node:.compact"]);
});

test("rejects element screenshots that match nothing in the main frame or have no visible box", async () => {
  const framed = createScreenshotManager({ inMainFrame: false });
  await assert.rejects(framed.manager.execute("screenshot", { target: "@0-16" }), /no main-frame element matched/u);
  const hidden = createScreenshotManager({ rect: { height: 0, width: 40, x: 0, y: 0 } });
  await assert.rejects(hidden.manager.execute("screenshot", { target: "#hidden" }), /no visible box/u);
  assert.deepEqual(hidden.released, ["node:#hidden"]);
  assert.deepEqual([...framed.screenshots, ...hidden.screenshots], []);
});

test("batches wheel input and parks the pointer in one driver command", async () => {
  const cdpCalls: Array<{ method: string; params: object }> = [];
  class FakeManager {
    calls = 0;
    async activePage() {
      return {
        sendCDP: async (method: string, params: object) => {
          cdpCalls.push({ method, params });
          return {};
        },
      };
    }
    async close() {}
    async execute(command: string, _params?: object) {
      this.calls += 1;
      return { command, scrolled: true };
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  const manager = new FakeManager();
  const result = await manager.execute("mouse.scroll", {
    deltaX: 0,
    deltaY: -300,
    intervalMs: 0,
    park: true,
    repeat: 3,
    x: 195,
    y: 500,
  });
  assert.equal(manager.calls, 3);
  assert.deepEqual(result, { command: "mouse.scroll", parked: true, repeat: 3, scrolled: true });
  assert.deepEqual(cdpCalls, [{
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseMoved", x: -1, y: -1 },
  }]);
});

test("dispatches repeated touch drags after the requested interval", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { cdpCalls, manager } = createTouchManager();
  const execution = manager.execute("workbench.touchScroll", {
    deltaX: 0,
    deltaY: -300,
    fling: false,
    intervalMs: 25,
    repeat: 2,
    speed: 600,
    x: 200,
    y: 500,
  });
  await new Promise(setImmediate);

  const firstGesture = touchEvents(cdpCalls);
  assert.equal(firstGesture[0]?.type, "touchStart");
  assert.equal(firstGesture.at(-1)?.type, "touchEnd");
  assert.equal(firstGesture.filter(({ type }) => type === "touchStart").length, 1);
  context.mock.timers.tick(24);
  await new Promise(setImmediate);
  assert.equal(touchEvents(cdpCalls).filter(({ type }) => type === "touchStart").length, 1);

  context.mock.timers.tick(1);
  const result = await execution;
  const events = touchEvents(cdpCalls);
  assert.equal(events.filter(({ type }) => type === "touchStart").length, 2);
  assert.equal(events.filter(({ type }) => type === "touchEnd").length, 2);
  const firstMoves = events
    .slice(1, events.findIndex(({ type }, index) => index > 0 && type === "touchEnd"))
    .filter(({ type }) => type === "touchMove");
  assert.ok(firstMoves.length > 1);
  assert.deepEqual(firstMoves.at(-1)?.touchPoints, [{ x: 200, y: 800 }]);
  assert.deepEqual(result, {
    fling: false,
    frames: firstMoves.length,
    repeat: 2,
  });
});

test("adds an accelerated final move only for fling gestures", async () => {
  const regular = createTouchManager();
  await regular.manager.execute("workbench.touchScroll", {
    deltaX: 0,
    deltaY: -300,
    fling: false,
    intervalMs: 0,
    repeat: 1,
    speed: 600,
    x: 200,
    y: 500,
  });
  const fling = createTouchManager();
  const result = await fling.manager.execute("workbench.touchScroll", {
    deltaX: 0,
    deltaY: -300,
    fling: true,
    intervalMs: 0,
    repeat: 1,
    speed: 600,
    x: 200,
    y: 500,
  });
  const regularMoves = touchEvents(regular.cdpCalls).filter(({ type }) => type === "touchMove");
  const flingMoves = touchEvents(fling.cdpCalls).filter(({ type }) => type === "touchMove");
  assert.equal(flingMoves.length, regularMoves.length + 1);
  assert.deepEqual(flingMoves.at(-2)?.touchPoints, [{ x: 200, y: 800 }]);
  assert.deepEqual(flingMoves.at(-1)?.touchPoints, [{ x: 200, y: 875 }]);
  assert.deepEqual(result, {
    fling: true,
    frames: flingMoves.length,
    repeat: 1,
  });
});

test("cancels an active touch gesture and propagates move failures", async () => {
  const { cdpCalls, manager } = createTouchManager(true);
  await assert.rejects(manager.execute("workbench.touchScroll", {
    deltaX: 0,
    deltaY: -300,
    fling: false,
    intervalMs: 0,
    repeat: 1,
    speed: 600,
    x: 200,
    y: 500,
  }), /touch move failed/);
  const events = touchEvents(cdpCalls);
  assert.equal(events[0]?.type, "touchStart");
  assert.deepEqual(events.at(-1), { touchPoints: [], type: "touchCancel" });
  assert.equal(events.some(({ type }) => type === "touchEnd"), false);
});

test("routes DevTools recordings to the recordings owner and disposes them on close", async () => {
  const methods: string[] = [];
  class FakeManager {
    async activePage() {
      return {
        sendCDP: async (method: string) => {
          methods.push(method);
          return method === "Runtime.getHeapUsage" ? { totalSize: 20, usedSize: 10 } : {};
        },
      };
    }
    async close() {}
    async execute(command: string, _params?: object) {
      return { command };
    }
  }
  patchBrowseDriverExtensions({ DriverSessionManager: FakeManager });
  const manager = new FakeManager();
  await manager.execute("workbench.profile", { operation: "start" });
  await manager.close();
  await assert.rejects(manager.execute("workbench.profile", { operation: "stop" }), /No CPU profile is running/u);
  assert.deepEqual(await manager.execute("workbench.heapUsage", {}), { totalBytes: 20, usedBytes: 10 });
  assert.ok(methods.includes("Profiler.start"));
});
