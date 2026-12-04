/*
 * Exports:
 * - THREAD_JUMP_ITEMS_ATTRIBUTE: names, on a transcript element, the items drawn from there on as space-separated ids.
 * - THREAD_GLIDE_REACH_VIEWPORTS: how near a destination must be to be glided to rather than flown to.
 * - findThreadJumpAnchor: where an item sits inside a thread scroll viewport, once the transcript has drawn it.
 * - readNearbyThreadJumpItems: which of the wanted items are on screen, or the closest drawn one on each side when none is.
 */
export const THREAD_JUMP_ITEMS_ATTRIBUTE = "data-thread-jump-items";
/** A destination within this many viewport heights is simply glided to; a farther one is flown to. */
export const THREAD_GLIDE_REACH_VIEWPORTS = 3;

const PLACEHOLDER = "[data-thread-measured-content='placeholder']";

/** Content skipped inside a placeholder has no geometry of its own; the outermost placeholder holds its measured space. */
function measurable(element: HTMLElement) {
  let held = element;
  for (let placeholder = element.closest<HTMLElement>(PLACEHOLDER); placeholder; placeholder = placeholder.parentElement?.closest<HTMLElement>(PLACEHOLDER) ?? null) {
    held = placeholder;
  }
  return held;
}

/** The most specific element naming the item: entries name theirs inside the windows that name them all. */
export function findThreadJumpAnchor(viewport: HTMLElement, itemId: string) {
  const named = viewport.querySelectorAll<HTMLElement>(`[${THREAD_JUMP_ITEMS_ATTRIBUTE}~="${CSS.escape(itemId)}"]`);
  const deepest = named[named.length - 1];
  return deepest ? measurable(deepest) : null;
}

export function readNearbyThreadJumpItems(viewport: HTMLElement, wanted: ReadonlySet<string>) {
  const bounds = viewport.getBoundingClientRect();
  // Later elements are the more specific ones, so they replace what a window around them said.
  const tops = new Map<string, number>();
  for (const element of viewport.querySelectorAll<HTMLElement>(`[${THREAD_JUMP_ITEMS_ATTRIBUTE}]`)) {
    const itemIds = (element.getAttribute(THREAD_JUMP_ITEMS_ATTRIBUTE) ?? "").split(" ").filter(itemId => wanted.has(itemId));
    if (!itemIds.length) continue;
    const top = measurable(element).getBoundingClientRect().top;
    for (const itemId of itemIds) tops.set(itemId, top);
  }
  const anchors = [...tops].map(([itemId, top]) => ({ itemId, top })).sort((left, right) => left.top - right.top);
  const visible = anchors.filter(({ top }) => top >= bounds.top && top < bounds.bottom);
  const nearest = visible.length ? visible : [
    anchors.filter(({ top }) => top < bounds.top).at(-1),
    anchors.find(({ top }) => top >= bounds.bottom),
  ];
  return nearest.flatMap(anchor => anchor ? [anchor.itemId] : []);
}
