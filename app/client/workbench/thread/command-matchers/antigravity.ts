/*
 * Exports:
 * - getAntigravityToolDisplay: summarise native agy calls: reads by their file and line range, focus updates hidden, any other tool by agy's own title.
 * - isAntigravityFileOperation: identify native agy edit_file and write_file calls.
 * - getAntigravityFileChanges: present edit_file as hunks placed where the daemon found each replacement, write_file as a create or a rewrite.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readAntigravityEdits, readNativeFileChangeMetadata } from "workbench-shared/workbench/provider/native-file-change-metadata";
import { AGENT_FOCUS_TOOL, AGENT_STEPS_TOOL } from "workbench-shared/workbench/thread/agent-steps";
import { lineDiff } from "../../file/line-diff";
import { createEmptyCommandSummaryStats, summarizeDisplayParts } from "./helpers";
import { nativeReadSummary } from "./native-tools";
import type { NativeFileChange } from "./native-file-changes";
import type { ThreadCommandDisplayPart, ThreadCommandSummaryDisplay } from "./types";

type NativeItem = Extract<ThreadItem, { type: "dynamicToolCall" }>;

const NAMESPACE = "antigravity";

const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
const positiveInteger = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
const record = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;

function titleSummary(claimedBy: string, parts: ThreadCommandDisplayPart[], omitFromDisplay = false): ThreadCommandSummaryDisplay {
  return { claimedBy, omitFromDisplay, shell: null, showShell: false, summaryKind: "matched",
    summaryStats: { ...createEmptyCommandSummaryStats(), otherCommands: 1 },
    summaryParts: parts, ongoingSummaryParts: parts,
    summaryText: summarizeDisplayParts(parts), ongoingSummaryText: summarizeDisplayParts(parts) };
}

export function getAntigravityToolDisplay(item: NativeItem): ThreadCommandSummaryDisplay | null {
  if (item.namespace !== NAMESPACE || item.tool === AGENT_STEPS_TOOL.tool || isAntigravityFileOperation(item)) return null;
  const args = record(item.arguments) ?? {};
  if (item.tool === "read_file") {
    const path = text(args.Path);
    if (path) {
      const start = positiveInteger(args.StartLine);
      const end = positiveInteger(args.EndLine);
      return nativeReadSummary({ claimedBy: "antigravity.read_file", path, offset: start,
        limit: start !== null && end !== null && end >= start ? end - start + 1 : null });
    }
  }
  // The live status line shows the focus; a row per update would flood the transcript.
  if (item.tool === AGENT_FOCUS_TOOL.tool) return titleSummary("antigravity.update_focus", [], true);
  const title = text(args.title)?.trim();
  return titleSummary(`antigravity.${item.tool}`, title ? [{ type: "text", text: title }] : [{ type: "text", text: item.tool, variant: "code" }]);
}

export function isAntigravityFileOperation(item: ThreadItem): item is NativeItem & { namespace: "antigravity"; tool: "edit_file" | "write_file" } {
  return item.type === "dynamicToolCall" && item.namespace === NAMESPACE && (item.tool === "edit_file" || item.tool === "write_file");
}

function hunkRows(before: string, after: string) {
  const { rows } = lineDiff(before, after);
  return {
    rows,
    oldCount: rows.filter(([mark]) => mark !== "+").length,
    newCount: rows.filter(([mark]) => mark !== "-").length,
    additions: rows.filter(([mark]) => mark === "+").length,
    deletions: rows.filter(([mark]) => mark === "-").length,
  };
}

/** Unified hunks once every replacement was found in the edited file; an edit's old start shifts by the lines earlier edits added. */
function editDiff(hunks: ReturnType<typeof hunkRows>[], starts: (number | null)[] | undefined) {
  if (!starts || starts.length !== hunks.length || starts.some(start => start === null)) return "";
  const placed = hunks.map((hunk, index) => ({ hunk, newStart: starts[index]! }));
  return placed.map(({ hunk, newStart }) => {
    const shift = placed.filter(other => other.newStart < newStart)
      .reduce((total, other) => total + other.hunk.newCount - other.hunk.oldCount, 0);
    return [`@@ -${newStart - shift},${hunk.oldCount} +${newStart},${hunk.newCount} @@`,
      ...hunk.rows.map(([mark, line]) => `${mark}${line}`)].join("\n");
  }).join("\n");
}

export function getAntigravityFileChanges(item: ThreadItem): NativeFileChange[] {
  if (!isAntigravityFileOperation(item)) return [];
  const args = record(item.arguments) ?? {};
  const path = text(args.Path);
  if (!path) return [];
  const failed = item.status === "failed" || item.success === false;
  const completed = !failed && item.status === "completed";
  const metadata = readNativeFileChangeMetadata(item.metadata);
  const evidence = {
    sourceItemId: item.id, sourceChangeIndex: 0, danger: failed,
    ...(failed && metadata.workbenchFailureKind ? { failureKind: metadata.workbenchFailureKind } : {}),
  };
  if (item.tool === "write_file") {
    if (args.Overwrite === true) {
      return [{ change: { path, kind: { type: "update", move_path: null }, diff: "" }, ...evidence,
        presentationLabel: failed ? "Failed to write" : completed ? "Wrote" : "Writing" }];
    }
    const lines = typeof args.Content === "string" && args.Content ? args.Content.replace(/\n$/u, "").split("\n") : [];
    const diff = completed && lines.length ? [`@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`)].join("\n") : "";
    return [{ change: { path, kind: { type: "add" }, diff }, ...evidence,
      ...(failed || diff ? {} : { summaryTotals: { additions: lines.length, deletions: 0 } }) }];
  }
  const hunks = readAntigravityEdits(args).map(edit => hunkRows(edit.target, edit.replacement));
  const diff = completed ? editDiff(hunks, metadata.editLineStarts) : "";
  const totals = hunks.reduce((total, hunk) => ({
    additions: total.additions + hunk.additions, deletions: total.deletions + hunk.deletions,
  }), { additions: 0, deletions: 0 });
  return [{ change: { path, kind: { type: "update", move_path: null }, diff }, ...evidence,
    ...(failed || diff ? {} : { summaryTotals: totals }) }];
}
