/*
 * Exports:
 * - ThreadInlineList: labels joined as an English list ("A, B, and C").
 * - ThreadAgentNameListEntry: one agent a command named, as its selector resolved.
 * - default ThreadAgentNameList: the named agents as an English list, each drawn as ThreadAgentReference draws it.
 */
"use client";

import { Fragment, type ReactNode } from "react";

import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import type { WorkbenchSubagentCommandDisplayTarget } from "../../../workbench/thread/thread-subagents";
import ThreadAgentReference from "./ThreadAgentReference";

export interface ThreadAgentNameListEntry extends Partial<Pick<WorkbenchSubagentCommandDisplayTarget, "fallbackName" | "identity" | "threadId">> {
  targetKey: string;
  thread?: RelatedThread | null;
}

function separator(index: number, count: number) {
  if (index === 0) return null;
  if (index < count - 1) return ", ";
  return count === 2 ? " and " : ", and ";
}

export function ThreadInlineList({ items }: { items: readonly { key: string; label: ReactNode }[] }) {
  return (
    <span className="min-w-0 truncate">
      {items.map((item, index) => <Fragment key={item.key}>{separator(index, items.length)}{item.label}</Fragment>)}
    </span>
  );
}

export default function ThreadAgentNameList({ entries }: { entries: readonly ThreadAgentNameListEntry[] }) {
  return (
    <ThreadInlineList
      items={entries.map((entry, index) => ({
        key: `${entry.targetKey}:${index}`,
        label: <ThreadAgentReference fallbackName={entry.fallbackName ?? null} identity={entry.identity} thread={entry.thread} threadId={entry.threadId ?? null} />,
      }))}
    />
  );
}
