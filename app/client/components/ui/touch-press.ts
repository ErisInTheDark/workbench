/*
 * Exports:
 * - TouchPressLift: the element a hold raises into its sheet or drag, and the element the finger is on inside it.
 * - TouchPressOpening: where a hold fired and what it lifts.
 * - TouchPressDrag: the drag a fired press drives once the finger moves.
 * - TouchPressContribution: what one element around a touch press offers it: a menu, a drag, and the element to lift.
 * - TOUCH_PRESS_SCROLLABLE_ATTRIBUTE: marks surfaces (an open sheet) whose own scrolling a fired press never blocks.
 * - contributeTouchPress: offer a menu, drag or lift to a touch press from its pointerdown; the first contribution starts the press.
 * - claimTouchPress: take a touch press for an element that handles its own hold (hold to confirm, press-drag pickers).
 * - isTouchPressTaken: whether a touch press already has an owner, for document-level fallbacks.
 * - liftedElementIn: the boxed element a press inside a wrapper lifts; a `display: contents` wrapper lifts its child.
 * - installTouchPressScrollLock: stop the page scrolling under a fired press; installed once, before any gesture.
 */
import { LONG_PRESS_MS, transitionLongPress, type LongPressDrag, type LongPressEvent, type LongPressState } from "./long-press-state";

export interface TouchPressLift {
  element: Element;
  target: Element;
}

export interface TouchPressOpening {
  lift: TouchPressLift | null;
  x: number;
  y: number;
}

export interface TouchPressDrag {
  move(x: number, y: number): void;
  drop(x: number, y: number): void;
  cancel(): void;
}

export interface TouchPressContribution {
  /** Opens the press's menu when the hold fires; false when there was nothing to open. */
  menu?: (opening: TouchPressOpening) => boolean;
  /** Puts the opened menu away when the press turns into a drag. */
  closeMenu?: () => void;
  /** Starts the drag, carrying the press's lifted element. */
  drag?: (lift: Element | null) => TouchPressDrag | null;
  /** The element to lift; null lifts nothing (a whole canvas). A menu's choice beats a drag's: the sheet shows it first. */
  lift?: Element | null;
}

export const TOUCH_PRESS_SCROLLABLE_ATTRIBUTE = "data-touch-press-scrollable";

interface Press {
  closeMenu?: () => void;
  drag?: TouchPressContribution["drag"];
  dragLift?: Element | null;
  drive: TouchPressDrag | null;
  menu?: TouchPressContribution["menu"];
  menuLift?: Element | null;
  pointerId: number;
  target: Element;
}

function liftOf(press: Press) {
  return (press.menuLift !== undefined ? press.menuLift : press.dragLift) ?? null;
}

/** Bubbling runs innermost first, so whatever is already offered stays. */
function merge(press: Press, contribution: TouchPressContribution) {
  if (!press.menu && contribution.menu) {
    press.menu = contribution.menu;
    press.closeMenu = contribution.closeMenu;
    press.menuLift = contribution.lift;
  }
  if (!press.drag && contribution.drag) {
    press.drag = contribution.drag;
    press.dragLift = contribution.lift;
  }
}

const taken = new WeakSet<Event>();
const pressesByEvent = new WeakMap<Event, Press>();
let active: Press | null = null;
let state: LongPressState = { kind: "idle" };
let timer: ReturnType<typeof setTimeout> | null = null;

/** Read through a call: `dispatch` moves the state, which narrowing at the call site cannot see. */
function isPending() {
  return state.kind === "pending";
}

function clearTimer() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function drive(press: Press, drag: LongPressDrag) {
  if (drag.kind === "start") {
    press.closeMenu?.();
    press.drive = press.drag?.(liftOf(press)) ?? null;
    press.drive?.move(drag.x, drag.y);
  } else if (drag.kind === "move") press.drive?.move(drag.x, drag.y);
  else if (drag.kind === "drop") press.drive?.drop(drag.x, drag.y);
  else press.drive?.cancel();
}

function dispatch(event: LongPressEvent) {
  const press = active;
  if (!press) return;
  const wasPending = state.kind === "pending";
  const result = transitionLongPress(state, event);
  state = result.state;
  if (wasPending && state.kind !== "pending") clearTimer();
  if (result.swallowClick) swallowNextClick();
  if (result.fired) {
    if ("vibrate" in navigator) navigator.vibrate(8);
    const element = liftOf(press);
    press.menu?.({ ...result.fired, lift: element ? { element, target: press.target } : null });
  }
  if (result.drag) drive(press, result.drag);
  if (state.kind === "idle") finish();
}

const onPointerMove = (event: PointerEvent) => {
  if (event.pointerType === "touch") dispatch({ kind: "move", pointerId: event.pointerId, x: event.clientX, y: event.clientY });
};
const onPointerUp = (event: PointerEvent) => {
  if (event.pointerType === "touch") dispatch({ kind: "up", pointerId: event.pointerId, x: event.clientX, y: event.clientY });
};
const onPointerCancel = (event: PointerEvent) => {
  if (active && event.pointerId === active.pointerId) dispatch({ kind: "cancel" });
};
// Another finger landing anywhere is a pinch or a second touch, never part of this press.
const onOtherPointerDown = (event: PointerEvent) => {
  if (event.pointerType !== "touch" || !active || event.pointerId === active.pointerId) return;
  taken.add(event);
  dispatch({ kind: "down", pointerId: event.pointerId, x: event.clientX, y: event.clientY, primary: event.isPrimary });
};
// Android raises its own context menu (or text selection) for a touch hold; whichever timer ends first fires, once.
const onContextMenu = (event: MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
  if (state.kind === "pending") dispatch({ kind: "elapsed", draggable: Boolean(active?.drag) });
};

const listeners = [
  ["pointermove", onPointerMove],
  ["pointerup", onPointerUp],
  ["pointercancel", onPointerCancel],
  ["pointerdown", onOtherPointerDown],
  ["contextmenu", onContextMenu],
] as const;

/** Window listeners follow the finger, so the press outlives its element unmounting or sliding off screen. */
function start(press: Press, event: PointerEvent) {
  active = press;
  state = { kind: "idle" };
  for (const [type, listener] of listeners) window.addEventListener(type, listener as EventListener, true);
  dispatch({ kind: "down", pointerId: event.pointerId, x: event.clientX, y: event.clientY, primary: event.isPrimary });
  if (isPending()) timer = setTimeout(() => dispatch({ kind: "elapsed", draggable: Boolean(press.drag) }), LONG_PRESS_MS);
}

function finish() {
  clearTimer();
  for (const [type, listener] of listeners) window.removeEventListener(type, listener as EventListener, true);
  active = null;
  state = { kind: "idle" };
}

let swallowing: (() => void) | null = null;

/** The release of a fired press makes a click; it must not also activate what was held. A fresh press forgets it. */
function swallowNextClick() {
  swallowing?.();
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    forget();
  };
  const forget = () => {
    window.removeEventListener("click", swallow, true);
    window.removeEventListener("pointerdown", forget, true);
    swallowing = null;
  };
  window.addEventListener("click", swallow, true);
  window.addEventListener("pointerdown", forget, true);
  swallowing = forget;
}

export function contributeTouchPress(event: PointerEvent, contribution: TouchPressContribution) {
  if (event.pointerType !== "touch") return;
  const press = pressesByEvent.get(event);
  if (press) {
    merge(press, contribution);
    return;
  }
  if (taken.has(event) || !(event.target instanceof Element)) return;
  taken.add(event);
  if (active) return;
  const next: Press = { drive: null, pointerId: event.pointerId, target: event.target };
  merge(next, contribution);
  pressesByEvent.set(event, next);
  start(next, event);
}

export function claimTouchPress(event: PointerEvent) {
  if (event.pointerType === "touch" && !pressesByEvent.has(event)) taken.add(event);
}

export function isTouchPressTaken(event: PointerEvent) {
  return taken.has(event);
}

export function liftedElementIn(wrapper: Element, target: EventTarget | null): Element {
  if (getComputedStyle(wrapper).display !== "contents" || !(target instanceof Element) || !wrapper.contains(target)) return wrapper;
  let element = target;
  while (element.parentElement && element.parentElement !== wrapper) element = element.parentElement;
  // Wrappers nest (a menu around a drag around a spring target), so keep going until something has a box.
  return element === target ? element : liftedElementIn(element, target);
}

/**
 * iOS only lets a page cancel scrolling when a non-passive touchmove listener was there before the touch began, so this
 * stays installed and blocks only while a press has fired: holding still, then moving, drags instead of scrolling.
 */
export function installTouchPressScrollLock() {
  const lock = (event: TouchEvent) => {
    if (state.kind !== "fired" && state.kind !== "dragging") return;
    if (event.target instanceof Element && event.target.closest(`[${TOUCH_PRESS_SCROLLABLE_ATTRIBUTE}]`)) return;
    if (event.cancelable) event.preventDefault();
  };
  window.addEventListener("touchmove", lock, { passive: false });
  return () => window.removeEventListener("touchmove", lock);
}
