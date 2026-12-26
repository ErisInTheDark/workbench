/*
 * Exports:
 * - animateTooltipExit: fade a closing tooltip surface out on a detached copy, remembering where it was so a warm
 *   neighbour taking over can glide from there.
 * - animateTooltipEnter: play a freshly placed tooltip surface in: a fade on first open, a glide from the departed
 *   neighbour's spot on a warm handoff.
 */

/** How soon after a neighbour leaves a fresh tooltip still counts as taking over from it. */
const HANDOFF_WINDOW_MS = 400;

interface Departure { at: number; rect: DOMRect; section: Element | null }
let departure: Departure | null = null;

let reducedMotionQuery: MediaQueryList | null = null;
function reducedMotion() {
  reducedMotionQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)");
  return reducedMotionQuery.matches;
}

function durationMs(value: string, fallback: number) {
  const number = Number.parseFloat(value);
  if (!Number.isFinite(number)) return fallback;
  return value.trim().endsWith("ms") ? number : number * 1000;
}

let timing: { easing: string; enter: number; exit: number } | null = null;
/** The theme's surface motion tokens, read once: reading them per tooltip forces a style recalc of the whole page. */
function surfaceTiming() {
  if (timing) return timing;
  const style = getComputedStyle(document.documentElement);
  const enter = durationMs(style.getPropertyValue("--transition-duration-surface"), 220);
  timing = { easing: style.getPropertyValue("--ease-surface").trim() || "ease-out", enter, exit: enter * 0.3 };
  return timing;
}

function takeDeparture(section: Element | null) {
  const found = departure && section && departure.section === section && Date.now() - departure.at < HANDOFF_WINDOW_MS
    ? departure : null;
  departure = null;
  return found;
}

export function animateTooltipExit(panel: HTMLElement, section: Element | null) {
  if (reducedMotion() || !panel.parentElement) return;
  const { easing, exit } = surfaceTiming();
  // Measured before the copy lands, so the read needs no fresh layout.
  const rect = panel.getBoundingClientRect();
  const copy = panel.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  copy.removeAttribute("role");
  copy.setAttribute("aria-hidden", "true");
  copy.style.pointerEvents = "none";
  panel.parentElement.append(copy);
  copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration: exit, easing, fill: "forwards" })
    .addEventListener("finish", () => copy.remove());
  departure = { at: Date.now(), rect, section };
}

export function animateTooltipEnter(panel: HTMLElement, section: Element | null) {
  const from = takeDeparture(section);
  if (reducedMotion()) return;
  const { easing, enter } = surfaceTiming();
  if (from) {
    const rect = panel.getBoundingClientRect();
    panel.animate([
      { opacity: 0.6, translate: `${from.rect.left - rect.left}px ${from.rect.top - rect.top}px` },
      { opacity: 1, translate: "0 0" },
    ], { duration: enter, easing });
    return;
  }
  panel.animate([{ opacity: 0, scale: "0.97" }, { opacity: 1, scale: "1" }], { duration: enter, easing });
}
