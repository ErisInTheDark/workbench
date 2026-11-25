/*
 * Exports:
 * - SidebarMotionBox: where one keyed element was or is, relative to its list; null while it is hidden (closed disclosure).
 * - SidebarMotionPlan: the moves, entries and exits one list change should animate.
 * - planSidebarMotion: compare keyed boxes before and after a change.
 */

export type SidebarMotionBox = { top: number; left: number; width: number; height: number } | null;

export interface SidebarMotionPlan {
  moves: Array<{ key: string; dx: number; dy: number }>;
  enters: string[];
  exits: string[];
}

/** Sub-pixel jitter is layout rounding, not motion. */
const MIN_SHIFT = 0.5;

/**
 * Keys present on both sides move; new keys enter and missing keys exit, unless they only became visible or hidden,
 * which their disclosure animates. `parents` maps a key to its tracked ancestor, so nested rows move with their folder
 * instead of twice. Nothing enters on a list's first change, which is its first paint.
 */
export function planSidebarMotion(
  before: ReadonlyMap<string, SidebarMotionBox>,
  after: ReadonlyMap<string, SidebarMotionBox>,
  parents: ReadonlyMap<string, string>,
  options: { first: boolean },
): SidebarMotionPlan {
  const deltas = new Map<string, { dx: number; dy: number }>();
  for (const [key, box] of after) {
    const previous = before.get(key);
    if (box && previous) deltas.set(key, { dx: previous.left - box.left, dy: previous.top - box.top });
  }
  const moves: SidebarMotionPlan["moves"] = [];
  for (const [key, delta] of deltas) {
    const parent = parents.get(key);
    const inherited = parent ? deltas.get(parent) : undefined;
    const dx = delta.dx - (inherited?.dx ?? 0);
    const dy = delta.dy - (inherited?.dy ?? 0);
    if (Math.abs(dx) >= MIN_SHIFT || Math.abs(dy) >= MIN_SHIFT) moves.push({ key, dx, dy });
  }
  const enters = options.first ? [] : [...after].flatMap(([key, box]) =>
    box && !before.has(key) && !(parents.has(key) && !before.has(parents.get(key)!) && after.has(parents.get(key)!)) ? [key] : []);
  const exits = [...before].flatMap(([key, box]) => box && !after.has(key) && !(parents.has(key) && !after.has(parents.get(key)!)) ? [key] : []);
  return { moves, enters, exits };
}
