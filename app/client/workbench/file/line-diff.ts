/*
 * Exports:
 * - LineDiffRow: one line of a line diff, kept, removed or added.
 * - LineChange: how a line of the new text differs from the old.
 * - lineDiff: the line diff of two texts, removals before additions as git prints them.
 * - wholeFilePatch: one whole-file hunk of every line, as `git diff -U<all>` prints it.
 * - changeSummary: how many separate runs of changed lines two texts differ by, and how many lines each side adds or removes.
 * - lineChanges: per line of the new text, whether it was added or modified, and where old lines were removed.
 */

export type LineDiffRow = readonly [" " | "-" | "+", string];
export type LineChange = "added" | "modified" | null;

function linesOf(text: string) {
  return text ? text.replace(/\n$/u, "").split("\n") : [];
}

/** Longest common subsequence over the lines between the shared prefix and suffix. */
export function lineDiff(before: string, after: string) {
  const a = linesOf(before);
  const b = linesOf(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const columns = midB.length + 1;
  const table = new Uint32Array((midA.length + 1) * columns);
  for (let i = midA.length - 1; i >= 0; i--) for (let j = midB.length - 1; j >= 0; j--) {
    table[i * columns + j] = midA[i] === midB[j]
      ? table[(i + 1) * columns + j + 1]! + 1
      : Math.max(table[(i + 1) * columns + j]!, table[i * columns + j + 1]!);
  }
  const rows: LineDiffRow[] = a.slice(0, prefix).map(line => [" ", line] as const);
  let i = 0;
  let j = 0;
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && midA[i] === midB[j]) { rows.push([" ", midA[i]!]); i++; j++; }
    else if (i < midA.length && (j >= midB.length || table[(i + 1) * columns + j]! >= table[i * columns + j + 1]!)) rows.push(["-", midA[i++]!]);
    else rows.push(["+", midB[j++]!]);
  }
  rows.push(...a.slice(a.length - suffix).map(line => [" ", line] as const));
  return { rows, oldCount: a.length, newCount: b.length };
}

export function wholeFilePatch(path: string, before: string | null, after: string) {
  const { rows, oldCount, newCount } = lineDiff(before ?? "", after);
  return [
    `diff --git a/${path} b/${path}`, before === null ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`,
    `@@ -${oldCount ? 1 : 0},${oldCount} +${newCount ? 1 : 0},${newCount} @@`,
    ...rows.map(([mark, line]) => `${mark}${line}`),
  ].join("\n") + "\n";
}

/** How many separate runs of changed lines the new text has against the old: what a reviewer steps through. */
export function changeSummary(before: string, after: string) {
  let runs = 0;
  let added = 0;
  let removed = 0;
  let inRun = false;
  for (const [mark] of lineDiff(before, after).rows) {
    if (mark !== " " && !inRun) runs++;
    if (mark === "+") added++;
    if (mark === "-") removed++;
    inRun = mark !== " ";
  }
  return { runs, added, removed };
}

/**
 * In each changed run, added lines replace removed ones in order (modified) and the rest are added. `removedBefore`
 * holds each new-line index that more lines were removed than added just before (the line count for the file's end).
 */
export function lineChanges(before: string, after: string) {
  const changes: LineChange[] = [];
  const removedBefore = new Set<number>();
  let removed = 0;
  // A run that also added lines marks them as modified, like vscode; only a run of removals alone marks the gap.
  let pureRemoval = true;
  for (const [mark] of lineDiff(before, after).rows) {
    if (mark === "-") { removed++; continue; }
    if (mark === "+") {
      changes.push(removed ? "modified" : "added");
      if (removed) removed--;
      pureRemoval = false;
      continue;
    }
    if (removed && pureRemoval) removedBefore.add(changes.length);
    removed = 0;
    pureRemoval = true;
    changes.push(null);
  }
  if (removed && pureRemoval) removedBefore.add(changes.length);
  return { changes, removedBefore };
}
