/* No production exports. Protect the vis frame bridge: the app's palette, injected control state, page-set controls and parent-synced controls, which frame messages become control changes (own focused frame, bounded id and JSON), frame heights, forwarded reference drags, when an agent's check page counts as settled, the control overrides a check page hands its frame, and grade requests between them. */
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { VIS_MAX_CONTROL_VALUE_LENGTH } from "./vis-contract";
import {
  acceptVisFrameControl, frameVisDocument, hostVisFrame, readVisFrameHeight, readVisFrameReferenceDrag, VIS_REFERENCE_DRAG_THRESHOLD_PX, VIS_FRAME_GRADE_LIMIT_MS, VIS_FRAME_GRADE_REPORT_KIND,
  VIS_FRAME_GRADE_REQUEST_KIND, VIS_FRAME_MAX_HEIGHT, VIS_FRAME_MIN_HEIGHT, VIS_FRAME_QUIET_MS, VIS_FRAME_SETTLE_LIMIT_MS,
  VIS_HOST_GRADE_GLOBAL, VIS_HOST_SETTLED_GLOBAL, visFrameControlsMessage, visFrameThemeMessage, type VisFrameSettle,
} from "./vis-frame";

const control = (id: unknown, value: unknown) => ({ kind: "workbench-vis-control", id, value });
const height = (value: unknown) => ({ kind: "workbench-vis-height", height: value });

interface FakeState { get(id: string): unknown; set(id: string, value: unknown): void; subscribe(listener: () => void): () => void }

/** A manual clock for page timers. */
function clock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    setTimeout: (run: () => void, ms: number) => { timers.set(nextId, { at: now + ms, run }); return nextId++; },
    clearTimeout: (id: number) => { timers.delete(id); },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers].sort(([, left], [, right]) => left.at - right.at)) {
        if (timer.at > now || !timers.has(id)) continue;
        timers.delete(id);
        timer.run();
      }
    },
  };
}

interface PageGlobals {
  setTimeout(callback: () => void, ms?: number): number;
  clearTimeout(id: number): void;
  fetch(url: string): Promise<unknown>;
  XMLHttpRequest: new () => { send(): void };
}

/** Runs the framed document's bridge script against a fake window, which is also the page's global scope, as in a frame. */
function bridge(controls: Record<string, string>, options: Parameters<typeof frameVisDocument>[2] = {}) {
  const framed = frameVisDocument("<!doctype html><p>page</p>", controls, options);
  const scripts = [...framed.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(match => match[1]!);
  const posted: unknown[] = [];
  const parent = { postMessage: (message: unknown) => posted.push(message) };
  const handlers = new Map<string, Array<(event: { source: unknown; data: unknown }) => void>>();
  const addEventListener = (kind: string, handler: (event: { source: unknown; data: unknown }) => void) => {
    handlers.set(kind, [...handlers.get(kind) ?? [], handler]);
  };
  const attributes: Record<string, string> = {};
  const documentElement = { setAttribute: (name: string, value: string) => { attributes[name] = value; } };
  const mutations: Array<() => void> = [];
  const resources: Array<() => void> = [];
  const requests: Array<{ resolve(value: unknown): void; reject(error: unknown): void }> = [];
  const time = clock();
  const removeEventListener = (kind: string, handler: (event: { source: unknown; data: unknown }) => void) => {
    handlers.set(kind, (handlers.get(kind) ?? []).filter(other => other !== handler));
  };
  const window: Record<string, unknown> = {
    addEventListener, removeEventListener, parent, document: { documentElement }, JSON, Object, Array, innerWidth: 400,
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    fetch: () => new Promise((resolve, reject) => { requests.push({ resolve, reject }); }),
    XMLHttpRequest: class {
      readonly #finished: Array<() => void> = [];
      addEventListener(_kind: string, listener: () => void) { this.#finished.push(listener); }
      send() { requests.push({ resolve: () => this.#finished.forEach(listener => listener()), reject: () => undefined }); }
    },
    MutationObserver: class { constructor(callback: () => void) { mutations.push(callback); } observe() {} },
    PerformanceObserver: class { constructor(callback: () => void) { resources.push(callback); } observe() {} },
  };
  window.window = window;
  for (const script of scripts) runInNewContext(script, window);
  const { audience, dragReference, grader, state } = window.wb as {
    audience: string; dragReference: (event: object, reference: object) => void; grader: (grade: (() => Promise<unknown>) | null) => void; state: FakeState;
  };
  const dispatch = (kind: string, source: unknown = null, data: unknown = null) => handlers.get(kind)?.forEach(handler => handler({ source, data }));
  /** Delivers a DOM-shaped event to the page's window listeners. */
  const fire = (kind: string, event: object) => {
    const sent = { preventDefault() {}, stopPropagation() {}, ...event };
    [...handlers.get(kind) ?? []].forEach(handler => (handler as unknown as (event: object) => void)(sent));
  };
  return {
    attributes, audience, dragReference, fire, framed, grader, posted, state, parent, clock: time, dispatch, requests,
    page: window as unknown as PageGlobals,
    watching: mutations.length + resources.length > 0,
    mutate: () => mutations.forEach(callback => callback()),
    loadResource: () => resources.forEach(callback => callback()),
    deliver: (source: unknown, data: unknown) => dispatch("message", source, data),
    settledCount: () => posted.filter(message => (message as { kind?: unknown }).kind === "workbench-vis-settled").length,
  };
}

/** Runs the check page's script, as the headless browser would. */
function host(controls: Record<string, string> = {}) {
  const script = /<script>([\s\S]*?)<\/script>/u.exec(hostVisFrame("http://127.0.0.1:4000/daemon/vis/x/live/", controls))![1]!;
  const received: unknown[] = [];
  const loads: Array<() => void> = [];
  const frame = {
    contentWindow: { postMessage: (message: unknown) => received.push(message) },
    style: {},
    addEventListener: (kind: string, handler: () => void) => { if (kind === "load") loads.push(handler); },
  };
  let handlers: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const time = clock();
  const page: Record<string, unknown> = {
    document: { querySelector: () => frame },
    addEventListener: (kind: string, handler: (typeof handlers)[number]) => { if (kind === "message") handlers.push(handler); },
    removeEventListener: (_kind: string, handler: (typeof handlers)[number]) => { handlers = handlers.filter(other => other !== handler); },
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, Math, isFinite,
  };
  page.window = page;
  runInNewContext(script, page);
  return {
    frame, clock: time, received,
    load: () => loads.forEach(handler => handler()),
    settled: page[VIS_HOST_SETTLED_GLOBAL] as Promise<VisFrameSettle>,
    grade: page[VIS_HOST_GRADE_GLOBAL] as () => Promise<unknown>,
    deliver: (source: unknown, data: unknown) => handlers.forEach(handler => handler({ source, data })),
  };
}

const GRADE_REQUEST = { kind: VIS_FRAME_GRADE_REQUEST_KIND };
const graded = (report: unknown, error?: string) => ({ kind: VIS_FRAME_GRADE_REPORT_KIND, report, ...(error ? { error } : {}) });
const asData = (value: unknown) => JSON.parse(JSON.stringify(value));

test("a frame with no grader answers a grade request at once with no report, so a check never waits out the limit", () => {
  const { deliver, parent, posted } = bridge({}, { audience: "agent" });
  deliver({}, GRADE_REQUEST);
  assert.deepEqual(posted, [], "only the check page may ask");
  deliver(parent, GRADE_REQUEST);
  assert.deepEqual(asData(posted), [graded(null)]);
});

test("a frame's grader answers with its report, or with why it failed", async () => {
  const { deliver, parent, posted, grader } = bridge({}, { audience: "agent" });
  grader(async () => ({ stages: ["one"] }));
  deliver(parent, GRADE_REQUEST);
  grader(async () => { throw new Error("probe broke"); });
  deliver(parent, GRADE_REQUEST);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(asData(posted), [graded({ stages: ["one"] }), graded(null, "probe broke")]);
});

test("the check page's grade takes its own frame's answer, or nothing at the limit", async () => {
  const answered = host();
  const answer = answered.grade();
  assert.deepEqual(asData(answered.received), [GRADE_REQUEST]);
  answered.deliver({}, graded({ stages: ["stranger"] }));
  answered.deliver(answered.frame.contentWindow, graded({ stages: ["one"] }));
  assert.deepEqual(asData(await answer), { report: { stages: ["one"] }, error: null });

  const silent = host();
  const nothing = silent.grade();
  silent.clock.advance(VIS_FRAME_GRADE_LIMIT_MS);
  assert.equal(await nothing, null);
});

const SETTLED = { kind: "workbench-vis-settled" };

test("an agent's check frame settles only after load and a quiet spell, which any change or resource load restarts", () => {
  const page = bridge({}, { audience: "agent" });
  page.mutate();
  page.clock.advance(VIS_FRAME_QUIET_MS * 4);
  assert.equal(page.settledCount(), 0, "nothing settles before the page loads");
  page.dispatch("load");
  page.clock.advance(VIS_FRAME_QUIET_MS - 1);
  page.mutate();
  page.clock.advance(VIS_FRAME_QUIET_MS - 1);
  page.loadResource();
  page.clock.advance(VIS_FRAME_QUIET_MS - 1);
  assert.equal(page.settledCount(), 0);
  page.clock.advance(1);
  assert.equal(page.settledCount(), 1);
});

test("a pending boot timer holds settling until it fires, however quiet the page is meanwhile", () => {
  const page = bridge({}, { audience: "agent" });
  page.page.setTimeout(() => page.mutate(), 2_000);
  page.dispatch("load");
  page.clock.advance(1_999);
  assert.equal(page.settledCount(), 0);
  page.clock.advance(1);
  page.clock.advance(VIS_FRAME_QUIET_MS - 1);
  assert.equal(page.settledCount(), 0, "what the timer did still needs a quiet spell");
  page.clock.advance(1);
  assert.equal(page.settledCount(), 1);
});

test("a cleared timer, or one past the settle limit, holds nothing", () => {
  const page = bridge({}, { audience: "agent" });
  const id = page.page.setTimeout(() => undefined, 1_000);
  page.page.setTimeout(() => undefined, VIS_FRAME_SETTLE_LIMIT_MS + 1);
  page.dispatch("load");
  page.page.clearTimeout(id);
  page.clock.advance(VIS_FRAME_QUIET_MS);
  assert.equal(page.settledCount(), 1);
});

test("an in-flight fetch or request holds settling until it finishes, failed or not", async () => {
  const page = bridge({}, { audience: "agent" });
  const fetched = page.page.fetch("data.json").catch(() => undefined);
  new page.page.XMLHttpRequest().send();
  page.dispatch("load");
  page.clock.advance(VIS_FRAME_QUIET_MS * 4);
  page.requests[1]!.resolve(null);
  page.clock.advance(VIS_FRAME_QUIET_MS * 4);
  assert.equal(page.settledCount(), 0, "the fetch is still out");
  page.requests[0]!.reject(new Error("offline"));
  await fetched;
  page.clock.advance(VIS_FRAME_QUIET_MS);
  assert.equal(page.settledCount(), 1);
});

test("the user's card frame never watches for settling, but a check drawing as the user does", () => {
  const page = bridge({});
  page.dispatch("load");
  page.clock.advance(VIS_FRAME_QUIET_MS * 4);
  assert.deepEqual([page.watching, page.settledCount()], [false, 0]);

  const check = bridge({}, { check: true });
  check.dispatch("load");
  check.clock.advance(VIS_FRAME_QUIET_MS);
  assert.deepEqual([check.audience, check.settledCount()], ["user", 1]);
});

test("the check page settles on its own frame's word, or gives up as busy at the limit", async () => {
  const quiet = host();
  quiet.clock.advance(VIS_FRAME_SETTLE_LIMIT_MS - 1);
  quiet.deliver(quiet.frame.contentWindow, SETTLED);
  assert.equal(await quiet.settled, "quiet");

  const busy = host();
  busy.deliver({}, SETTLED);
  busy.deliver(busy.frame.contentWindow, { kind: "workbench-vis-height", height: 100 });
  busy.clock.advance(VIS_FRAME_SETTLE_LIMIT_MS);
  assert.equal(await busy.settled, "busy", "only its own frame's settled message counts");
});

test("a check page hands its control overrides to its frame once loaded, and a plain check page sends none", () => {
  const overrides = { "closed record": "\"line\"", note: JSON.stringify("</script>") };
  const overridden = host(overrides);
  assert.deepEqual(overridden.received, []);
  overridden.load();
  // The page script runs in its own realm, so compare as data.
  assert.deepEqual(JSON.parse(JSON.stringify(overridden.received)), [visFrameControlsMessage(overrides)]);

  const plain = host();
  plain.load();
  assert.deepEqual(plain.received, []);
});

test("a framed page paints in the app's palette from the start and follows the card's changes, never another window's", () => {
  const { attributes, deliver, parent } = bridge({}, { theme: "magical-girl" });
  assert.equal(attributes["data-workbench-theme"], "magical-girl");
  deliver({}, visFrameThemeMessage("winter"));
  assert.equal(attributes["data-workbench-theme"], "magical-girl");
  for (const theme of ["\"><script>", "", 1, "x".repeat(33)]) deliver(parent, { kind: "workbench-vis-theme", theme });
  assert.equal(attributes["data-workbench-theme"], "magical-girl");
  deliver(parent, visFrameThemeMessage("winter"));
  assert.equal(attributes["data-workbench-theme"], "winter");
});

test("a framed page starts from the injected control state, which cannot break out of its script", () => {
  const { framed, state } = bridge({ tab: "\"card\"", note: JSON.stringify("</script><script>alert(1)</script>") });
  assert.equal(state.get("tab"), "card");
  assert.equal(state.get("note"), "</script><script>alert(1)</script>");
  assert.equal(state.get("missing"), undefined);
  assert.equal(framed.match(/<\/script>/gu)?.length, 1, "only the bridge's own closing tag");
});

test("a page knows whether the user's card or the agent's headless check is showing it", () => {
  assert.equal(bridge({}).audience, "user");
  assert.equal(bridge({}, { audience: "agent" }).audience, "agent");
});

test("setting a control updates the page, tells subscribers and posts it to the card", () => {
  const { posted, state } = bridge({});
  let notified = 0;
  state.subscribe(() => { notified += 1; });
  state.set("tab", { pick: "step" });
  // The bridge runs in another realm, so its objects compare by content.
  assert.equal(JSON.stringify(state.get("tab")), "{\"pick\":\"step\"}");
  assert.equal(notified, 1);
  assert.equal(JSON.stringify(posted), JSON.stringify([control("tab", "{\"pick\":\"step\"}")]));
});

test("control state the card relays from elsewhere replaces the page's, and other windows cannot", () => {
  const { deliver, parent, state } = bridge({ tab: "\"current\"" });
  const before = state.get("tab");
  deliver({}, visFrameControlsMessage({ tab: "\"card\"" }));
  assert.equal(state.get("tab"), before);
  deliver(parent, visFrameControlsMessage({ tab: "\"card\"" }));
  assert.equal(state.get("tab"), "card");
});

test("the card's own frame can set a control while the user is in it", () => {
  assert.deepEqual(acceptVisFrameControl({ fromOwnFrame: true, userInFrame: true, data: control("tab", "\"a\"") }), { id: "tab", value: "\"a\"" });
});

test("control messages from other windows, or while the user is outside the frame, are dropped", () => {
  assert.equal(acceptVisFrameControl({ fromOwnFrame: false, userInFrame: true, data: control("tab", "1") }), null);
  assert.equal(acceptVisFrameControl({ fromOwnFrame: true, userInFrame: false, data: control("tab", "1") }), null);
});

test("malformed ids, non-JSON and oversized values are dropped", () => {
  for (const data of [
    null, "1", { kind: "other", id: "tab", value: "1" }, control("", "1"), control("x".repeat(201), "1"), control(1, "1"),
    control("tab", 1), control("tab", ""), control("tab", "{nope"), control("tab", `"${"x".repeat(VIS_MAX_CONTROL_VALUE_LENGTH)}"`),
  ]) {
    assert.equal(acceptVisFrameControl({ fromOwnFrame: true, userInFrame: true, data }), null);
  }
});

test("a dragged title posts nothing until it moves past the threshold, then each phase with its reference, and swallows the ending click", () => {
  const page = bridge({});
  const captured: number[] = [];
  const pointer = (x: number, extra: object = {}) => ({ pointerId: 1, clientX: x, clientY: 0, ...extra });
  page.dragReference(
    { button: 0, pointerType: "mouse", ...pointer(0), currentTarget: { setPointerCapture: (id: number) => captured.push(id) } },
    { kind: "question", id: "look", label: "Look" },
  );
  page.fire("pointermove", pointer(VIS_REFERENCE_DRAG_THRESHOLD_PX - 1));
  page.fire("pointermove", pointer(40, { pointerId: 2 }));
  assert.deepEqual(page.posted, [], "a click-sized wobble or another pointer starts nothing");
  page.fire("pointermove", pointer(20));
  page.fire("pointerup", pointer(30));
  const drags = page.posted.map(message => readVisFrameReferenceDrag({ fromOwnFrame: true, data: asData(message) }));
  assert.deepEqual(drags.map(drag => [drag?.phase, drag?.x, drag?.width]), [["start", 20, 400], ["move", 20, 400], ["end", 30, 400]]);
  assert.deepEqual(drags[0]?.reference, { kind: "question", id: "look", label: "Look" });
  assert.deepEqual(captured, [1]);
  let swallowed = false;
  page.fire("click", { preventDefault: () => { swallowed = true; } });
  assert.equal(swallowed, true, "the click ending a drag never toggles what was dragged");
  page.clock.advance(0);
  swallowed = false;
  page.fire("click", { preventDefault: () => { swallowed = true; } });
  assert.equal(swallowed, false, "later clicks reach the page");
});

test("reference drags come only from the card's own frame, with a known kind and bounded id and label", () => {
  const drag = (reference: object) => ({ kind: "workbench-vis-reference-drag", phase: "move", x: 1, y: 2, width: 400, reference });
  const good = { kind: "story", id: "Proposals", label: "Proposals" };
  assert.deepEqual(readVisFrameReferenceDrag({ fromOwnFrame: true, data: drag(good) })?.reference, good);
  assert.equal(readVisFrameReferenceDrag({ fromOwnFrame: false, data: drag(good) }), null);
  assert.equal(readVisFrameReferenceDrag({ fromOwnFrame: true, data: drag({ ...good, kind: "file" }) }), null);
  assert.equal(readVisFrameReferenceDrag({ fromOwnFrame: true, data: drag({ ...good, label: "x".repeat(201) }) }), null);
  assert.equal(readVisFrameReferenceDrag({ fromOwnFrame: true, data: { ...drag(good), phase: "teleport" } }), null);
  assert.equal(readVisFrameReferenceDrag({ fromOwnFrame: true, data: { ...drag(good), width: 0 } }), null, "no width, no way to place it");
});

test("frame heights come only from the card's own frame and stay within bounds", () => {
  assert.equal(readVisFrameHeight({ fromOwnFrame: true, data: height(320.2) }), 321);
  assert.equal(readVisFrameHeight({ fromOwnFrame: true, data: height(0) }), VIS_FRAME_MIN_HEIGHT);
  assert.equal(readVisFrameHeight({ fromOwnFrame: true, data: height(1e9) }), VIS_FRAME_MAX_HEIGHT);
  assert.equal(readVisFrameHeight({ fromOwnFrame: false, data: height(320) }), null);
  for (const data of [height("320"), height(Number.NaN), control("tab", "1"), null]) {
    assert.equal(readVisFrameHeight({ fromOwnFrame: true, data }), null);
  }
});
