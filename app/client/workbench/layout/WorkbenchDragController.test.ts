/*
 * Tests:
 * - pointer threshold, boundary-gated proximity, scoped target delivery, geometry caching, final-coordinate drop, cancellation, and cleanup.
 * - OS file drags: file-only targets, dropped file delivery, swallowed misses, and leaving the window.
 * - forwarded drags: target selection and drop from reported positions, one at a time, stale handles inert.
 */
import assert from "node:assert/strict";
import test from "node:test";

import WorkbenchDragController from "./WorkbenchDragController";
import { WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID, WORKBENCH_FILE_DROP_TARGET_ID, WORKBENCH_THREAD_ORDER_DROP_TARGET_ID } from "./workbench-drag";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

const fixtureIdentityValues = {
  WorkbenchThreadId: {
    "thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
  },
};

test("the controller resolves extended targets inside the closest boundary and drops at final coordinates", () => {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const style: Record<string, string> = {
    cursor: "crosshair",
    overflow: "auto",
    overscrollBehavior: "contain",
    touchAction: "pan-y",
    userSelect: "text",
  };
  const boundary = { dataset: {}, getBoundingClientRect: () => ({ bottom: 1_000, left: 0, right: 100, top: 0 }) } as unknown as HTMLElement;
  const hit = { closest: () => boundary } as unknown as Element;
  let currentHit: Element | null = hit;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    addEventListener: (type: string, listener: (event: Event) => void) => {
      const values = listeners.get(type) ?? new Set(); values.add(listener); listeners.set(type, values);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => { listeners.get(type)?.delete(listener); },
  } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body: { style }, elementFromPoint: () => currentHit } });
  const dispatch = (type: string, x: number, y: number) => {
    const event = { clientX: x, clientY: y, preventDefault: () => undefined, stopPropagation: () => undefined } as unknown as PointerEvent;
    for (const listener of [...listeners.get(type) ?? []]) listener(event);
  };
  try {
    const controller = new WorkbenchDragController();
    const drops: string[] = [];
    let rectangleReads = 0;
    const target = (top: number, key: string, selectionPriority = 0) => ({
      boundary,
      dropTargetId: WORKBENCH_THREAD_ORDER_DROP_TARGET_ID,
      element: { getBoundingClientRect: () => {
        rectangleReads += 1;
        return { bottom: top + 1, left: 10, right: 90, top };
      } } as unknown as HTMLElement,
      onDrop: () => { drops.push(key); },
      preview: () => ({ action: "pinned" as const, label: `drop ${key}` }),
      range: { x: 24, y: 100_000 },
      selectionPriority,
    });
    const first = controller.registerTarget(target(10, "first"));
    const second = controller.registerTarget(target(990, "second"));
    const preferred = controller.registerTarget(target(990, "preferred", 10));
    const firstSnapshots: Array<ReturnType<typeof first.getSnapshot>> = [];
    const secondSnapshots: Array<ReturnType<typeof second.getSnapshot>> = [];
    first.subscribe(() => { firstSnapshots.push(first.getSnapshot()); });
    second.subscribe(() => { secondSnapshots.push(second.getSnapshot()); });
    const idleActivity = controller.getActivitySnapshot();
    controller.begin({ button: 0, clientX: 0, clientY: 0 }, {
      dropTargetIds: [WORKBENCH_THREAD_ORDER_DROP_TARGET_ID],
      label: "thread",
      payload: { canWait: true, ownerProjectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), priorities: ["pinned", "main", "snoozed"], projectSourceKey: fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("codex:thread"), section: "pinned", sourceKey: "codex:thread", target: { kind: "provider", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"] }, type: "thread-row" },
    });
    dispatch("pointermove", 14, 14);
    assert.equal(controller.getSnapshot().active, false);
    dispatch("pointermove", 50, 400);
    const activeActivity = controller.getActivitySnapshot();
    assert.deepEqual(style, {
      cursor: "grabbing",
      overflow: "auto",
      overscrollBehavior: "contain",
      touchAction: "pan-y",
      userSelect: "none",
    });
    assert.equal(controller.getSnapshot().selectedRegistrationId, preferred.registrationId);
    assert.deepEqual(controller.getSnapshot().targetPreview, { action: "pinned", label: "drop preferred" });
    assert.deepEqual(firstSnapshots, []);
    assert.deepEqual(secondSnapshots, []);
    assert.equal(rectangleReads, 3);
    dispatch("pointermove", 50, 600);
    assert.equal(controller.getSnapshot().selectedRegistrationId, preferred.registrationId);
    assert.deepEqual(firstSnapshots, []);
    assert.deepEqual(secondSnapshots, []);
    assert.equal(controller.getActivitySnapshot(), activeActivity);
    assert.equal(rectangleReads, 3);
    dispatch("scroll", 0, 0);
    dispatch("pointermove", 50, 600);
    assert.equal(rectangleReads, 6);
    assert.deepEqual(controller.getSnapshot().targetPreview, { action: "pinned", label: "drop preferred" });
    dispatch("pointerup", 50, 300);
    assert.deepEqual(drops, ["preferred"]);
    assert.equal(rectangleReads, 9);
    assert.equal(controller.getSnapshot().active, false);
    assert.equal(controller.getActivitySnapshot(), idleActivity);
    assert.deepEqual(style, {
      cursor: "crosshair",
      overflow: "auto",
      overscrollBehavior: "contain",
      touchAction: "pan-y",
      userSelect: "text",
    });
    currentHit = { closest: () => null } as unknown as Element;
    controller.begin({ button: 0, clientX: 0, clientY: 0 }, {
      dropTargetIds: [WORKBENCH_THREAD_ORDER_DROP_TARGET_ID],
      label: "thread",
      payload: { canWait: true, ownerProjectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), priorities: ["pinned", "main", "snoozed"], projectSourceKey: fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("codex:thread"), section: "pinned", sourceKey: "codex:thread", target: { kind: "provider", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"] }, type: "thread-row" },
    });
    dispatch("pointermove", 50, 600);
    assert.equal(controller.getSnapshot().selectedRegistrationId, null);
    controller.cancel();
    first.unregister(); second.unregister(); preferred.unregister(); controller.dispose();
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else Reflect.deleteProperty(globalThis, "document");
  }
});

test("OS file drags reach only file targets, deliver the dropped files, and swallow drops that miss", () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener: () => undefined, removeEventListener: () => undefined } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body: { style: {} }, elementFromPoint: () => null } });
  const viewListeners = new Map<string, (event: DragEvent) => void>();
  const view = {
    addEventListener: (type: string, listener: (event: DragEvent) => void) => { viewListeners.set(type, listener); },
    removeEventListener: (type: string) => { viewListeners.delete(type); },
  } as unknown as Window;
  const zip = { name: "repo.zip" } as File;
  const fileDrag = (type: string, x: number, files: File[] = []) => {
    let prevented = false;
    const dataTransfer = { types: ["Files"], items: { length: 1 }, files, dropEffect: "" };
    viewListeners.get(type)?.({
      clientX: x, clientY: 5, dataTransfer, relatedTarget: null,
      preventDefault: () => { prevented = true; }, stopPropagation: () => undefined,
    } as unknown as DragEvent);
    return { prevented, dropEffect: dataTransfer.dropEffect };
  };
  try {
    const controller = new WorkbenchDragController();
    const stop = controller.observeFileDrags(view);
    const dropped: Array<readonly File[]> = [];
    const element = { getBoundingClientRect: () => ({ bottom: 10, left: 0, right: 10, top: 0 }) } as unknown as HTMLElement;
    controller.registerTarget({ boundary: null, dropTargetId: WORKBENCH_THREAD_ORDER_DROP_TARGET_ID, element, onDrop: () => assert.fail() });
    controller.registerTarget({
      boundary: null, dropTargetId: WORKBENCH_FILE_DROP_TARGET_ID, element,
      onDrop: payload => { if (payload.type === "files") dropped.push(payload.files); },
      preview: () => ({ action: "attach", label: "Composer" }),
    });
    assert.deepEqual(fileDrag("dragover", 5), { prevented: true, dropEffect: "copy" });
    assert.equal(controller.getSnapshot().label, "1 file");
    assert.deepEqual(controller.getSnapshot().targetPreview, { action: "attach", label: "Composer" });
    fileDrag("drop", 5, [zip]);
    assert.deepEqual(dropped, [[zip]]);
    assert.equal(controller.getSnapshot().active, false);
    assert.deepEqual(fileDrag("dragover", 50), { prevented: true, dropEffect: "none" });
    assert.equal(fileDrag("drop", 50, [zip]).prevented, true, "a missed drop never reaches the browser");
    assert.deepEqual(dropped, [[zip]]);
    fileDrag("dragover", 5);
    fileDrag("dragleave", 5);
    assert.equal(controller.getSnapshot().active, false, "leaving the window ends the drag");
    stop();
    assert.equal(viewListeners.size, 0);
    controller.dispose();
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else Reflect.deleteProperty(globalThis, "document");
  }
});

test("forwarded drags select and drop on targets like pointer drags, and a cancelled or replaced handle does nothing", () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener: () => undefined, removeEventListener: () => undefined } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body: { style: {} }, elementFromPoint: () => null } });
  try {
    const controller = new WorkbenchDragController();
    const dropped: string[] = [];
    controller.registerTarget({
      boundary: null, dropTargetId: WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID,
      element: { getBoundingClientRect: () => ({ bottom: 10, left: 0, right: 10, top: 0 }) } as unknown as HTMLElement,
      onDrop: (payload, point) => { if (payload.type === "vis-reference") dropped.push(`${payload.reference.id}@${point.x}`); },
    });
    const options = {
      dropTargetIds: [WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID], label: "Look",
      payload: { type: "vis-reference" as const, reference: { kind: "question" as const, id: "look" } },
    };
    const drag = controller.beginForwarded(options)!;
    assert.equal(controller.beginForwarded(options), null, "one drag at a time");
    drag.move(50, 50);
    assert.equal(controller.getSnapshot().selectedRegistrationId, null);
    drag.move(5, 5);
    assert.notEqual(controller.getSnapshot().selectedRegistrationId, null);
    drag.drop(6, 5);
    assert.deepEqual(dropped, ["look@6"]);
    assert.equal(controller.getSnapshot().active, false);
    drag.drop(6, 5);
    assert.deepEqual(dropped, ["look@6"], "a finished handle drops nothing");

    const cancelled = controller.beginForwarded(options)!;
    cancelled.move(5, 5);
    cancelled.cancel();
    assert.equal(controller.getSnapshot().active, false);
    const next = controller.beginForwarded(options)!;
    cancelled.drop(5, 5);
    assert.deepEqual(dropped, ["look@6"], "an old handle never drops the next drag");
    next.cancel();
    controller.dispose();
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else Reflect.deleteProperty(globalThis, "document");
  }
});

test("touch pointers cannot arm drag listeners or suppress their click", () => {
  const listeners: string[] = [];
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    addEventListener: (type: string) => { listeners.push(type); },
    removeEventListener: () => undefined,
  } });

  try {
    const controller = new WorkbenchDragController();
    const started = controller.begin({ button: 0, clientX: 12, clientY: 18, pointerType: "touch" }, {
      dropTargetIds: [WORKBENCH_THREAD_ORDER_DROP_TARGET_ID],
      label: "thread",
      payload: { canWait: true, ownerProjectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), priorities: ["pinned", "main", "snoozed"], projectSourceKey: fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("codex:thread"), section: "pinned", sourceKey: "codex:thread", target: { kind: "provider", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"] }, type: "thread-row" },
    });

    assert.equal(started, false);
    assert.deepEqual(listeners, []);
    assert.equal(controller.getSnapshot().active, false);
    controller.dispose();
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
  }
});
