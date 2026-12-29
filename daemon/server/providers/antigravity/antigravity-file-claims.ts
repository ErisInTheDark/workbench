/*
 * Exports:
 * - antigravityFileTargets: the absolute paths an agy tool call writes, or null when it is no file edit.
 * - antigravityClaimDenial: the agent-facing reason a claim check refuses an agy file edit, or null when it allows it.
 */
import path from "node:path";
import { WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX } from "workbench-shared/workbench/thread/workbench-file-change";
import { describeHeldClaimDenial, type WorkbenchFileClaimCheckResult } from "../../lib/workbench/file-claim-check";
import type { AcpToolCallFields } from "./acp-protocol";

/** agy's file tools (hooks docs, "Tool matchers"), titled `Run write_file?` when agy asks first. */
const FILE_TOOL_TITLE = /^Run(?:ning)? (?:write_file|edit_file)\??$/u;
const EDIT_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

export function antigravityFileTargets(call: Pick<AcpToolCallFields, "kind" | "title" | "locations" | "rawInput">, cwd: string) {
  if (!EDIT_KINDS.has(call.kind ?? "") && !FILE_TOOL_TITLE.test(call.title?.trim() ?? "")) return null;
  const input = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
    ? call.rawInput as Record<string, unknown> : {};
  const paths = call.locations?.length ? call.locations.map(location => location.path)
    : typeof input.Path === "string" && input.Path.trim() ? [input.Path] : [];
  return paths.map(target => path.resolve(cwd, target));
}

export function antigravityClaimDenial(result: WorkbenchFileClaimCheckResult) {
  if (result.allowed) return null;
  if (result.modeDenial) return result.modeDenial;
  if (!result.uncoveredPaths.length) return describeHeldClaimDenial(result);
  return `${WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX}${result.uncoveredPaths.join(", ")}. Claim every path before editing.`;
}
