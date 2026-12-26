/*
 * Exports:
 * - FileLineRanges: lines of one file a user picked, as inclusive [start, end] ranges in ascending order.
 * - FileLineRanges.fromNumbers: compress line numbers into ranges.
 * - FileLineRanges.text: the file links that refer to the ranges in message text.
 * - FileLineRanges.label: short pill label, such as `Panel.tsx:13-15, 20`.
 * - FileLineRanges.key: stable identity of one pick.
 * - FileLineRanges.count: how many lines the ranges cover.
 */
export interface FileLineRanges {
  readonly path: string;
  readonly ranges: readonly (readonly [start: number, end: number])[];
}

function span([start, end]: readonly [number, number]) {
  return start === end ? String(start) : `${start}-${end}`;
}

export const FileLineRanges = {
  fromNumbers(path: string, numbers: Iterable<number>): FileLineRanges {
    const sorted = [...new Set(numbers)].sort((a, b) => a - b);
    const ranges: [number, number][] = [];
    for (const line of sorted) {
      const last = ranges.at(-1);
      if (last && line === last[1] + 1) last[1] = line;
      else ranges.push([line, line]);
    }
    return { path, ranges };
  },
  text: ({ path, ranges }: FileLineRanges) => ranges.map(range => `#[${path}:${span(range)}]`).join(" "),
  label: ({ path, ranges }: FileLineRanges) => `${path.split("/").at(-1) ?? path}:${ranges.map(span).join(", ")}`,
  key: ({ path, ranges }: FileLineRanges) => `${path}:${ranges.map(span).join(",")}`,
  count: ({ ranges }: FileLineRanges) => ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0),
};
