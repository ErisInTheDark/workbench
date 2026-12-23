/*
 * Exports:
 * - fittingCount: how many leading items fit one line beside a trailing "+N" for the rest.
 */

/**
 * How many leading items of `widths` fit in `available` on one line, `gap` apart, leaving room for the `more` label
 * (its width given the count left over) whenever any are left out.
 */
export function fittingCount(widths: readonly number[], gap: number, available: number, more: (left: number) => number) {
  let used = 0;
  for (let count = 0; count < widths.length; count += 1) {
    used += (count ? gap : 0) + widths[count]!;
    const left = widths.length - count - 1;
    if (used + (left ? gap + more(left) : 0) > available) return count;
  }
  return widths.length;
}
