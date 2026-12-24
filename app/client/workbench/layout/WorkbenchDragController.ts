/*
 * Exports:
 * - WorkbenchDropTargetRegistration/WorkbenchDropTargetHandle/WorkbenchDropTargetSnapshot: target registration and scoped live-selection contracts.
 * - WorkbenchDragActivitySnapshot/WorkbenchDragSnapshot: stable lifecycle and live-coordinate snapshots.
 * - WorkbenchSpringTargetRegistration: something a drag opens by resting on it.
 * - WorkbenchDragOptions: what a drag carries, where it may drop, and the element it came from.
 * - WorkbenchForwardedDrag: the position and ending reports of a drag whose pointer another frame or a touch hold owns.
 * - default WorkbenchDragController: own pointer threshold, cached target resolution, scoped notifications, body state, click suppression,
 *   OS file drags (observeFileDrags), forwarded drags (beginForwarded), spring-loaded targets, and cleanup.
 */
import {
  IDLE_SPRING_LOAD, SPRING_LOAD_MS, transitionSpringLoad, type SpringLoadState, type SpringLoadTransition,
} from "./spring-load-state";
import { WORKBENCH_FILE_DROP_TARGET_ID, type WorkbenchDragPayload, type WorkbenchThreadDragPreview } from "./workbench-drag";

export interface WorkbenchDropTargetRegistration {
  boundary: HTMLElement | null;
  dropTargetId: string;
  element: HTMLElement;
  enabled?: (payload: WorkbenchDragPayload) => boolean;
  onDrop: (payload: WorkbenchDragPayload, point: { x: number; y: number }) => void;
  preview?: (payload: WorkbenchDragPayload) => WorkbenchThreadDragPreview | null;
  range?: { x?: number; y?: number };
  selectionPriority?: number;
}

export interface WorkbenchDropTargetSnapshot {
  selected: boolean;
  x: number;
  y: number;
}

export interface WorkbenchDropTargetHandle {
  getSnapshot: () => WorkbenchDropTargetSnapshot;
  registrationId: number;
  subscribe: (listener: () => void) => () => void;
  unregister: () => void;
}

/** Something a drag opens by resting on it (a row, tab, closed folder or pane edge), as a tap would. */
export interface WorkbenchSpringTargetRegistration {
  element: HTMLElement;
  enabled?: (payload: WorkbenchDragPayload) => boolean;
  open: () => void;
}

export interface WorkbenchDragOptions {
  dropTargetIds: readonly string[];
  label: string;
  payload: WorkbenchDragPayload;
  /** The dragged element; it never spring-opens under its own drag. */
  source?: Element | null;
}

/** Reports for a drag started with `beginForwarded`, in page coordinates. */
export interface WorkbenchForwardedDrag {
  move(x: number, y: number): void;
  drop(x: number, y: number): void;
  cancel(): void;
}

export interface WorkbenchDragActivitySnapshot {
  active: boolean;
  label: string;
  payload: WorkbenchDragPayload | null;
}

export interface WorkbenchDragSnapshot {
  active: boolean;
  label: string;
  /** A touch drag carries a copy of what was held under the finger. */
  lift: Element | null;
  payload: WorkbenchDragPayload | null;
  selectedRegistrationId: number | null;
  targetPreview: WorkbenchThreadDragPreview | null;
  x: number;
  y: number;
}

/** Targets inside closed disclosures keep their boxes but cannot be seen, so they never take a drop. */
function isRendered(element: HTMLElement) {
  return typeof element.checkVisibility === "function" ? element.checkVisibility({ visibilityProperty: true }) : true;
}

interface RegisteredTarget extends WorkbenchDropTargetRegistration {
  listeners: Set<() => void>;
  registrationId: number;
  snapshot: WorkbenchDropTargetSnapshot;
}

interface TargetGeometry {
  rect: DOMRect;
  target: RegisteredTarget;
}

/** Pixels a pressed pointer travels before a drag starts; shorter wobbles stay clicks. */
const DRAG_START_DISTANCE = 20;
const IDLE_ACTIVITY_SNAPSHOT: WorkbenchDragActivitySnapshot = { active: false, label: "", payload: null };
const IDLE_SNAPSHOT: WorkbenchDragSnapshot = { active: false, label: "", lift: null, payload: null, selectedRegistrationId: null, targetPreview: null, x: 0, y: 0 };
const SPRING_ARMED_ATTRIBUTE = "data-spring-armed";

interface PendingDrag {
  label: string;
  lift: Element | null;
  payload: WorkbenchDragPayload;
  source: Element | null;
  startX: number;
  startY: number;
}
const IDLE_TARGET_SNAPSHOT: WorkbenchDropTargetSnapshot = { selected: false, x: 0, y: 0 };

export default class WorkbenchDragController {
  private activitySnapshot = IDLE_ACTIVITY_SNAPSHOT;
  private allowedTargetIds = new Set<string>();
  private bodyState: Record<"cursor" | "userSelect", string> | null = null;
  private geometryCache: TargetGeometry[] | null = null;
  private nextRegistrationId = 1;
  private pending: PendingDrag | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private snapshot = IDLE_SNAPSHOT;
  private spring: SpringLoadState<WorkbenchSpringTargetRegistration> = IDLE_SPRING_LOAD;
  private springTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly springTargets = new Map<Element, WorkbenchSpringTargetRegistration>();
  private readonly targets = new Map<number, RegisteredTarget>();

  readonly getActivitySnapshot = () => this.activitySnapshot;
  readonly getSnapshot = () => this.snapshot;
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  registerTarget(target: WorkbenchDropTargetRegistration): WorkbenchDropTargetHandle {
    const registrationId = this.nextRegistrationId++;
    const registeredTarget: RegisteredTarget = {
      ...target,
      listeners: new Set(),
      registrationId,
      snapshot: IDLE_TARGET_SNAPSHOT,
    };
    this.targets.set(registrationId, registeredTarget);
    this.invalidateGeometry();
    if (this.snapshot.active) this.refreshGeometryObservation();
    let registered = true;
    return {
      getSnapshot: () => registeredTarget.snapshot,
      registrationId,
      subscribe: (listener) => {
        registeredTarget.listeners.add(listener);
        return () => { registeredTarget.listeners.delete(listener); };
      },
      unregister: () => {
        if (!registered) return;
        registered = false;
        if (this.snapshot.selectedRegistrationId === registrationId) {
          this.update({ ...this.snapshot, selectedRegistrationId: null });
        }
        this.targets.delete(registrationId);
        registeredTarget.listeners.clear();
        this.invalidateGeometry();
        if (this.snapshot.active) this.refreshGeometryObservation();
      },
    };
  }

  /** Returns how to unregister. */
  registerSpringTarget(target: WorkbenchSpringTargetRegistration) {
    this.springTargets.set(target.element, target);
    return () => {
      if (this.springTargets.get(target.element) !== target) return;
      this.springTargets.delete(target.element);
      if (this.spring.armed === target || this.spring.opened === target) this.observeSpring(null);
    };
  }

  /** A touch press drags through `beginForwarded` once it has been held, so touch never starts here. */
  begin(event: { button: number; clientX: number; clientY: number; pointerType?: string }, options: WorkbenchDragOptions) {
    if (event.button !== 0 || event.pointerType === "touch" || this.pending || this.snapshot.active) return false;
    this.allowedTargetIds = new Set(options.dropTargetIds);
    this.pending = {
      label: options.label, lift: null, payload: options.payload, source: options.source ?? null, startX: event.clientX, startY: event.clientY,
    };
    window.addEventListener("pointermove", this.handlePointerMove, { passive: false });
    window.addEventListener("pointerup", this.handlePointerUp, { once: true });
    window.addEventListener("pointercancel", this.handlePointerCancel, { once: true });
    return true;
  }

  /**
   * Follows files dragged in from outside the app through the same targets, and swallows every file drop so a miss never
   * makes the browser open the file. Returns the cleanup.
   */
  observeFileDrags(view: Window = window) {
    const listeners = {
      dragenter: this.handleFileDragOver,
      dragover: this.handleFileDragOver,
      dragleave: this.handleFileDragLeave,
      drop: this.handleFileDrop,
    } satisfies Record<string, (event: DragEvent) => void>;
    for (const [type, listener] of Object.entries(listeners)) view.addEventListener(type, listener as EventListener, true);
    return () => {
      for (const [type, listener] of Object.entries(listeners)) view.removeEventListener(type, listener as EventListener, true);
      if (this.pending?.payload.type === "files") this.finish();
    };
  }

  /**
   * A drag whose pointer this window never sees, such as one a cross-origin vis frame forwards: the caller reports each
   * position in page coordinates and how it ended. Null while another drag runs; a handle outlived by its drag does nothing.
   */
  beginForwarded(options: WorkbenchDragOptions & { lift?: Element | null }): WorkbenchForwardedDrag | null {
    if (this.pending || this.snapshot.active) return null;
    this.allowedTargetIds = new Set(options.dropTargetIds);
    const pending: PendingDrag = {
      label: options.label, lift: options.lift ?? null, payload: options.payload, source: options.source ?? null, startX: 0, startY: 0,
    };
    this.pending = pending;
    const current = () => this.pending === pending;
    return {
      move: (x, y) => { if (current()) this.moveTo(x, y); },
      drop: (x, y) => {
        if (!current()) return;
        const target = this.snapshot.active ? this.resolveTarget(x, y, true) : null;
        this.finish();
        target?.onDrop(pending.payload, { x, y });
      },
      cancel: () => { if (current()) this.finish(); },
    };
  }

  cancel() { this.finish(); }

  dispose() {
    this.finish();
    for (const target of this.targets.values()) target.listeners.clear();
    this.targets.clear();
    this.springTargets.clear();
    this.listeners.clear();
  }

  private readonly handlePointerMove = (event: PointerEvent) => {
    if (!this.pending) return;
    if (!this.snapshot.active
      && Math.hypot(event.clientX - this.pending.startX, event.clientY - this.pending.startY) < DRAG_START_DISTANCE) return;
    event.preventDefault();
    this.moveTo(event.clientX, event.clientY);
  };

  /** Activates the pending drag on its first move, then follows it to (x, y). */
  private moveTo(x: number, y: number) {
    if (!this.pending) return;
    if (!this.snapshot.active) {
      this.installBodyState();
      this.installGeometryInvalidation();
    }
    const selected = this.resolveTarget(x, y);
    this.update({
      active: true,
      label: this.pending.label,
      lift: this.pending.lift,
      payload: this.pending.payload,
      selectedRegistrationId: selected?.registrationId ?? null,
      targetPreview: selected?.preview?.(this.pending.payload) ?? null,
      x,
      y,
    });
    this.observeSpring(this.resolveSpringTarget(x, y));
  }

  /**
   * The innermost enabled spring target under the point, never the dragged element or anything around it. Every layer at
   * the point counts: drag-time overlays (drop zones) sit over the rows they belong beside.
   */
  private resolveSpringTarget(x: number, y: number) {
    const pending = this.pending;
    if (!pending || !this.springTargets.size) return null;
    for (const hit of document.elementsFromPoint(x, y)) {
      for (let element: Element | null = hit; element; element = element.parentElement) {
        const target = this.springTargets.get(element);
        if (!target || target.enabled?.(pending.payload) === false) continue;
        if (pending.source && (element.contains(pending.source) || pending.source.contains(element))) return null;
        return target;
      }
    }
    return null;
  }

  private observeSpring(target: WorkbenchSpringTargetRegistration | null) {
    this.applySpring(transitionSpringLoad(this.spring, { kind: "over", target }));
  }

  private applySpring(result: SpringLoadTransition<WorkbenchSpringTargetRegistration>) {
    this.spring.armed?.element.removeAttribute(SPRING_ARMED_ATTRIBUTE);
    this.spring = result.state;
    this.spring.armed?.element.setAttribute(SPRING_ARMED_ATTRIBUTE, "");
    if (result.timer) {
      if (this.springTimer !== null) clearTimeout(this.springTimer);
      this.springTimer = result.timer === "start"
        ? setTimeout(() => {
          this.springTimer = null;
          this.applySpring(transitionSpringLoad(this.spring, { kind: "elapsed" }));
        }, SPRING_LOAD_MS)
        : null;
    }
    if (result.open) {
      result.open.open();
      this.invalidateGeometry();
    }
  }

  private readonly handlePointerUp = (event: PointerEvent) => {
    const wasActive = this.snapshot.active;
    if (wasActive) event.preventDefault();
    const target = wasActive ? this.resolveTarget(event.clientX, event.clientY, true) : null;
    const payload = this.pending?.payload ?? null;
    this.finish();
    if (target && payload) target.onDrop(payload, { x: event.clientX, y: event.clientY });
    if (wasActive) window.addEventListener("click", this.suppressClick, { capture: true, once: true });
  };

  private readonly handlePointerCancel = () => { this.finish(); };

  private readonly handleFileDragOver = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer?.types.includes("Files") || (this.pending && this.pending.payload.type !== "files")) return;
    event.preventDefault();
    if (!this.pending) {
      const count = transfer.items.length;
      this.allowedTargetIds = new Set([WORKBENCH_FILE_DROP_TARGET_ID]);
      this.pending = {
        label: count === 1 ? "1 file" : `${count} files`,
        lift: null,
        payload: { count, files: [], type: "files" },
        source: null,
        startX: event.clientX,
        startY: event.clientY,
      };
      this.installGeometryInvalidation();
    }
    const selected = this.resolveTarget(event.clientX, event.clientY);
    transfer.dropEffect = selected ? "copy" : "none";
    const selectedRegistrationId = selected?.registrationId ?? null;
    // Dragover repeats while the pointer rests, so only a move or a new target notifies.
    if (this.snapshot.active && this.snapshot.x === event.clientX && this.snapshot.y === event.clientY
      && this.snapshot.selectedRegistrationId === selectedRegistrationId) return;
    this.observeSpring(this.resolveSpringTarget(event.clientX, event.clientY));
    this.update({
      active: true,
      label: this.pending.label,
      lift: null,
      payload: this.pending.payload,
      selectedRegistrationId,
      targetPreview: selected?.preview?.(this.pending.payload) ?? null,
      x: event.clientX,
      y: event.clientY,
    });
  };

  /** Only leaving the window ends it; a drag that turns out to still be inside restarts on its next dragover. */
  private readonly handleFileDragLeave = (event: DragEvent) => {
    if (this.pending?.payload.type === "files" && event.relatedTarget === null) this.finish();
  };

  private readonly handleFileDrop = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer?.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.pending?.payload.type !== "files") return;
    const target = this.resolveTarget(event.clientX, event.clientY, true);
    const files = [...transfer.files];
    this.finish();
    target?.onDrop({ count: files.length, files, type: "files" }, { x: event.clientX, y: event.clientY });
  };
  private readonly invalidateGeometry = () => { this.geometryCache = null; };
  private readonly suppressClick = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };

  private resolveTarget(x: number, y: number, refresh = false) {
    if (refresh) this.invalidateGeometry();
    const geometry = this.getTargetGeometry();
    const hit = document.elementFromPoint(x, y);
    const closestBoundary = hit?.closest<HTMLElement>("[data-workbench-drop-target-boundary]") ?? null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestPriority = Number.NEGATIVE_INFINITY;
    let selected: RegisteredTarget | null = null;
    for (const { rect, target } of geometry) {
      if (!this.pending || target.enabled?.(this.pending.payload) === false) continue;
      const direct = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      if (!direct) {
        if (target.boundary && closestBoundary !== target.boundary) continue;
        const rangeX = target.range?.x ?? 0;
        const rangeY = target.range?.y ?? 0;
        if (x < rect.left - rangeX || x > rect.right + rangeX || y < rect.top - rangeY || y > rect.bottom + rangeY) continue;
      }
      const dx = Math.max(rect.left - x, 0, x - rect.right);
      const dy = Math.max(rect.top - y, 0, y - rect.bottom);
      const distance = Math.hypot(dx, dy);
      const priority = target.selectionPriority ?? 0;
      if (
        priority > bestPriority
        || (priority === bestPriority && distance < bestDistance)
        || (priority === bestPriority && distance === bestDistance && target.registrationId < (selected?.registrationId ?? Number.POSITIVE_INFINITY))
      ) {
        bestPriority = priority;
        bestDistance = distance;
        selected = target;
      }
    }
    return selected;
  }

  private finish() {
    window.removeEventListener("pointermove", this.handlePointerMove);
    window.removeEventListener("pointerup", this.handlePointerUp);
    window.removeEventListener("pointercancel", this.handlePointerCancel);
    window.removeEventListener("resize", this.invalidateGeometry);
    window.removeEventListener("scroll", this.invalidateGeometry, true);
    window.removeEventListener("toggle", this.invalidateGeometry, true);
    window.removeEventListener("transitionend", this.invalidateGeometry, true);
    this.applySpring(transitionSpringLoad(this.spring, { kind: "end" }));
    this.pending = null;
    this.allowedTargetIds.clear();
    this.geometryCache = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.restoreBodyState();
    this.update(IDLE_SNAPSHOT);
  }

  private getTargetGeometry() {
    if (this.geometryCache) return this.geometryCache;
    this.geometryCache = [...this.targets.values()]
      .filter((target) => this.allowedTargetIds.has(target.dropTargetId) && isRendered(target.element))
      .map((target) => ({ rect: target.element.getBoundingClientRect(), target }));
    return this.geometryCache;
  }

  private installGeometryInvalidation() {
    this.invalidateGeometry();
    window.addEventListener("resize", this.invalidateGeometry);
    window.addEventListener("scroll", this.invalidateGeometry, true);
    window.addEventListener("toggle", this.invalidateGeometry, true);
    // A pane sliding under the drag moves its targets without resizing or scrolling anything.
    window.addEventListener("transitionend", this.invalidateGeometry, true);
    this.refreshGeometryObservation();
  }

  private refreshGeometryObservation() {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof ResizeObserver === "undefined") return;
    this.resizeObserver = new ResizeObserver(this.invalidateGeometry);
    const observed = new Set<HTMLElement>();
    for (const target of this.targets.values()) {
      if (!observed.has(target.element)) {
        observed.add(target.element);
        this.resizeObserver.observe(target.element);
      }
      if (target.boundary && !observed.has(target.boundary)) {
        observed.add(target.boundary);
        this.resizeObserver.observe(target.boundary);
      }
    }
  }

  private installBodyState() {
    this.bodyState = {
      cursor: document.body.style.cursor,
      userSelect: document.body.style.userSelect,
    };
    Object.assign(document.body.style, { cursor: "grabbing", userSelect: "none" });
  }

  private restoreBodyState() {
    if (!this.bodyState) return;
    Object.assign(document.body.style, this.bodyState);
    this.bodyState = null;
  }

  private update(snapshot: WorkbenchDragSnapshot) {
    const previousSelectedRegistrationId = this.snapshot.selectedRegistrationId;
    this.snapshot = snapshot;
    this.activitySnapshot = snapshot.active && snapshot.payload
      ? this.activitySnapshot.active
        ? this.activitySnapshot
        : { active: true, label: snapshot.label, payload: snapshot.payload }
      : IDLE_ACTIVITY_SNAPSHOT;
    if (previousSelectedRegistrationId !== snapshot.selectedRegistrationId) {
      this.updateTargetSnapshot(previousSelectedRegistrationId, IDLE_TARGET_SNAPSHOT);
    }
    if (snapshot.selectedRegistrationId !== null) {
      this.updateTargetSnapshot(snapshot.selectedRegistrationId, {
        selected: true,
        x: snapshot.x,
        y: snapshot.y,
      });
    }
    for (const listener of this.listeners) listener();
  }

  private updateTargetSnapshot(registrationId: number | null, snapshot: WorkbenchDropTargetSnapshot) {
    if (registrationId === null) return;
    const target = this.targets.get(registrationId);
    if (!target) return;
    target.snapshot = snapshot;
    for (const listener of target.listeners) listener();
  }
}
