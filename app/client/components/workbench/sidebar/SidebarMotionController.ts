/*
 * Exports:
 * - SIDEBAR_MOTION_KEY_ATTRIBUTE/sidebarMotionKey: the attribute naming an element a sidebar list animates by key, and its props.
 * - ghostSidebarElement: play a removed element's exit on an inert clone left where it was.
 * - default SidebarMotionController: animate one list's keyed elements across changes: moves slide from where they
 *   were shown, entries fade in and exits leave as inert ghosts. Only the list's own renders animate; rows keep their
 *   height between them, and renders that change nothing in the list measure nothing.
 */
import { prefersReducedMotion, surfaceMotionTiming } from "../../../tailwind/motion-timing";
import { DISCLOSURE_EASING_ATTRIBUTE } from "../../ui/Disclosure";
import { planSidebarMotion, type SidebarMotionBox } from "./sidebar-motion-plan";

export const SIDEBAR_MOTION_KEY_ATTRIBUTE = "data-sidebar-motion-key";

/** Props naming an element its list animates, by a key unique in that list. */
export function sidebarMotionKey(key: string) {
  return { [SIDEBAR_MOTION_KEY_ATTRIBUTE]: key };
}

/**
 * A removed element, cloned back over its container where it was (`box`, relative to `container`) and played out with
 * `keyframes`; inert, untracked, and gone once its exit ends.
 */
export function ghostSidebarElement({ element, box, container, overlay, keyframes, timing }: {
  element: HTMLElement;
  box: NonNullable<SidebarMotionBox>;
  container: HTMLElement;
  /** An empty, absolutely inset child of a positioned ancestor, holding ghosts above the content. */
  overlay: HTMLElement;
  keyframes: Keyframe[];
  timing: KeyframeAnimationOptions;
}) {
  const ghost = element.cloneNode(true) as HTMLElement;
  for (const keyed of [ghost, ...ghost.querySelectorAll<HTMLElement>(`[${SIDEBAR_MOTION_KEY_ATTRIBUTE}]`)]) {
    keyed.removeAttribute(SIDEBAR_MOTION_KEY_ATTRIBUTE);
  }
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  const offset = overlay.getBoundingClientRect();
  const origin = container.getBoundingClientRect();
  Object.assign(ghost.style, {
    position: "absolute", margin: "0", pointerEvents: "none",
    top: `${box.top - (offset.top - origin.top)}px`, left: `${box.left - (offset.left - origin.left)}px`,
    width: `${box.width}px`, height: `${box.height}px`,
  });
  overlay.append(ghost);
  void ghost.animate(keyframes, timing).finished.catch(() => undefined).finally(() => ghost.remove());
}

const MAX_TRACKED = 400;
const CONTAINER_ATTRIBUTE = "data-sidebar-motion-container";

interface Seen {
  box: SidebarMotionBox;
  element: HTMLElement;
  parent: string | null;
}


export default class SidebarMotionController {
  private container: HTMLElement | null = null;
  private overlay: HTMLElement | null = null;
  private captured = new Map<string, Seen>();
  /** The list's shown height when captured, so a list that grows or shrinks eases to its new height. */
  private capturedHeight: number | null = null;
  private resizing: Animation | null = null;
  private readonly moving = new WeakMap<HTMLElement, Animation>();
  /** Motion this list started that has not ended; while any runs, what is on screen is not what was last measured. */
  private readonly running = new Set<Animation>();
  private played = false;
  /** The list changed (DOM or size) since `captured` was measured. */
  private dirty = true;
  private mutations: MutationObserver | null = null;
  private resizes: ResizeObserver | null = null;

  attachContainer = (element: HTMLElement | null) => {
    if (element === this.container) return;
    this.mutations?.disconnect();
    this.resizes?.disconnect();
    this.mutations = null;
    this.resizes = null;
    this.dirty = true;
    element?.setAttribute(CONTAINER_ATTRIBUTE, "");
    this.container = element;
    if (!element) return;
    if (typeof MutationObserver === "function") {
      this.mutations = new MutationObserver(records => this.noteMutations(records));
      this.mutations.observe(element, { attributes: true, characterData: true, childList: true, subtree: true });
    }
    if (typeof ResizeObserver === "function") {
      this.resizes = new ResizeObserver(() => { this.dirty = true; });
      this.resizes.observe(element);
    }
  };

  attachOverlay = (element: HTMLElement | null) => {
    this.overlay = element;
  };

  /** Runs while the list renders, before the commit moves anything: what is on screen now, mid-animation included. */
  capture() {
    if (!this.container || this.unchanged()) return;
    this.captured = this.measure();
    this.capturedHeight = this.container.getBoundingClientRect().height;
  }

  /** Runs after the commit: animate every keyed element from where `capture` saw it. */
  play() {
    if (!this.container) return;
    const first = !this.played;
    this.played = true;
    if (!first && this.unchanged()) return;
    this.animate(this.measure(), { first });
    this.capturedHeight = this.container.getBoundingClientRect().height;
    // What it measured is the list as it now stands; the only records since are this play's own ghosts.
    this.mutations?.takeRecords();
    this.dirty = false;
  }

  dispose() {
    this.mutations?.disconnect();
    this.resizes?.disconnect();
    this.overlay?.replaceChildren();
  }

  /** Nothing in the list changed or moves since the last measure, so it still describes the screen. */
  private unchanged() {
    this.noteMutations(this.mutations?.takeRecords() ?? []);
    return !this.dirty && !this.running.size;
  }

  private noteMutations(records: readonly MutationRecord[]) {
    if (records.some(record => !this.overlay?.contains(record.target))) this.dirty = true;
  }

  private track(animation: Animation) {
    this.running.add(animation);
    const done = () => { this.running.delete(animation); };
    void animation.finished.then(done, done);
    return animation;
  }

  private animate(after: Map<string, Seen>, options: { first: boolean }) {
    const before = this.captured;
    this.captured = after;
    if (prefersReducedMotion()) return;
    const parents = new Map<string, string>();
    for (const map of [before, after]) {
      for (const [key, seen] of map) if (seen.parent) parents.set(key, seen.parent);
    }
    const plan = planSidebarMotion(
      new Map([...before].map(([key, seen]) => [key, seen.box])),
      new Map([...after].map(([key, seen]) => [key, seen.box])),
      parents, { first: options.first },
    );
    const visible = this.visibleBand();
    const timing = surfaceMotionTiming();
    // A disclosure easing open or shut moves everything after it itself; sliding those rows too would move them twice.
    const disclosing = Boolean(this.container?.querySelector(`details[${DISCLOSURE_EASING_ATTRIBUTE}]`));
    const moves = disclosing ? [] : plan.moves;
    if (!disclosing && !options.first) this.resize(timing);
    for (const { key, dx, dy } of moves) {
      const seen = after.get(key)!;
      const from = before.get(key)!.box!;
      if (visible && !this.overlaps(from, visible) && !this.overlaps(seen.box!, visible)) continue;
      this.moving.get(seen.element)?.cancel();
      this.moving.set(seen.element, this.track(seen.element.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], timing)));
    }
    for (const key of plan.enters) {
      this.track(after.get(key)!.element.animate(
        [{ opacity: 0, transform: "translateY(0.35rem) scale(0.985)" }, { opacity: 1, transform: "none" }], timing));
    }
    for (const key of plan.exits) this.ghost(before.get(key)!, timing);
  }

  private measure() {
    const container = this.container!;
    const origin = container.getBoundingClientRect();
    const seen = new Map<string, Seen>();
    const keyed = container.querySelectorAll<HTMLElement>(`[${SIDEBAR_MOTION_KEY_ATTRIBUTE}]`);
    // Measuring forces layout per element; past this a list (a huge open file tree) changes without motion.
    if (keyed.length > MAX_TRACKED) return seen;
    for (const element of keyed) {
      const key = element.getAttribute(SIDEBAR_MOTION_KEY_ATTRIBUTE);
      // A nested list (a device's scope tree) animates its own keys, which may repeat its siblings' keys.
      if (element.parentElement?.closest(`[${CONTAINER_ATTRIBUTE}]`) !== container) continue;
      if (!key || seen.has(key) || this.overlay?.contains(element)) continue;
      // Rows a disclosure hides or is easing ride with it as a whole: no reads, no motion of their own.
      if (this.withinDisclosure(element)) {
        seen.set(key, { element, parent: null, box: null });
        continue;
      }
      const rect = element.getBoundingClientRect();
      const parent = element.parentElement?.closest<HTMLElement>(`[${SIDEBAR_MOTION_KEY_ATTRIBUTE}]`);
      seen.set(key, {
        element,
        parent: parent && container.contains(parent) ? parent.getAttribute(SIDEBAR_MOTION_KEY_ATTRIBUTE) : null,
        box: rect.width || rect.height
          ? { top: rect.top - origin.top, left: rect.left - origin.left, width: rect.width, height: rect.height } : null,
      });
    }
    return seen;
  }

  private ghost({ box, element }: Seen, timing: KeyframeAnimationOptions) {
    if (!this.overlay || !this.container || !box) return;
    ghostSidebarElement({
      element, box, container: this.container, overlay: this.overlay, timing,
      keyframes: [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(0.97)" }],
    });
  }

  /**
   * Rows that arrive or leave change the list's height at once; easing the list from its shown height lets what follows
   * it (the rest of the sidebar) move down or up with the rows instead of jumping.
   */
  private resize(timing: KeyframeAnimationOptions) {
    const container = this.container!;
    const from = this.capturedHeight;
    this.resizing?.cancel();
    const to = container.getBoundingClientRect().height;
    this.resizing = null;
    if (from === null || Math.abs(from - to) < 0.5) return;
    this.resizing = this.track(container.animate([{ height: `${from}px` }, { height: `${to}px` }], timing));
  }

  /** Inside a disclosure of this list that is shut or easing; the summary itself stays outside. */
  private withinDisclosure(element: HTMLElement) {
    for (let details = element.parentElement?.closest("details"); details && this.container!.contains(details);
      details = details.parentElement?.closest("details")) {
      if (details.querySelector(":scope > summary")?.contains(element)) continue;
      if (!details.open || details.hasAttribute(DISCLOSURE_EASING_ATTRIBUTE)) return true;
    }
    return false;
  }

  /** The scrolled band of the nearest scrolling ancestor; motion wholly outside it is skipped. */
  private visibleBand() {
    let scroller = this.container?.parentElement ?? null;
    while (scroller && !/(auto|scroll)/u.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller || !this.container) return null;
    const band = scroller.getBoundingClientRect();
    const origin = this.container.getBoundingClientRect();
    return { top: band.top - origin.top, bottom: band.bottom - origin.top };
  }

  private overlaps(box: NonNullable<SidebarMotionBox>, band: { top: number; bottom: number }) {
    return box.top + box.height > band.top && box.top < band.bottom;
  }
}
