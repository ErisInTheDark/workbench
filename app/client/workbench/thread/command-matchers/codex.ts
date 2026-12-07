/*
 * Exports:
 * - CodexViewImageCall: Codex's `view_image` item drawn as the native read call it is.
 * - readCodexImageViewCall: present a stored `imageView` item as that call, so it shares the native read row and image.
 * - getCodexToolDisplay: summarise that call as a read of its file.
 */
import { z } from "workbench-shared/schema";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { nativeReadSummary } from "./native-tools";
import type { ThreadCommandSummaryDisplay } from "./types";

export type CodexViewImageCall = Extract<ThreadItem, { type: "dynamicToolCall" }> & {
  namespace: "codex"; tool: "view_image"; arguments: { path: string };
};

const ImageViewValueSchema = z.object({ path: z.string().min(1) });

/** One call per item, so unchanged items keep their presentation identity across rebuilds. */
const presentedCalls = new WeakMap<ThreadItem, CodexViewImageCall>();

export function readCodexImageViewCall(item: ThreadItem): CodexViewImageCall | null {
  const cached = presentedCalls.get(item);
  if (cached) return cached;
  const value = item.type === "imageView" ? item
    : item.type === "generic" && item.nativeType === "imageView" ? item.safeValue : null;
  const parsed = value === null ? null : ImageViewValueSchema.safeParse(value);
  if (!parsed?.success) return null;
  const call: CodexViewImageCall = {
    type: "dynamicToolCall", id: item.id, namespace: "codex", tool: "view_image", arguments: { path: parsed.data.path },
    status: "completed", contentItems: null, success: true, durationMs: null,
  };
  presentedCalls.set(item, call);
  return call;
}

export function getCodexToolDisplay(item: Extract<ThreadItem, { type: "dynamicToolCall" }>): ThreadCommandSummaryDisplay | null {
  if (item.namespace !== "codex" || item.tool !== "view_image") return null;
  const parsed = ImageViewValueSchema.safeParse(item.arguments);
  return parsed.success ? nativeReadSummary({ claimedBy: "codex.view_image", path: parsed.data.path }) : null;
}
