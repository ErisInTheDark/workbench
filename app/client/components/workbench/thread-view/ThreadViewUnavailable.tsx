/*
 * Exports:
 * - default ThreadViewUnavailable: the centred alert a thread view shows instead of its transcript when the thread cannot open here.
 */
"use client";

import type { ReactNode } from "react";

import AlertBubble, { type AlertLevel } from "../AlertBubble";

export default function ThreadViewUnavailable({ children, detail, icon, level, title }: {
  /** Extra content under the detail, such as a way to reach the thread's owner. */
  children?: ReactNode;
  detail: ReactNode;
  icon?: ReactNode;
  level: Extract<AlertLevel, "info" | "error">;
  title: string;
}) {
  return (
    <div className="flex h-full min-h-0 items-center justify-center px-6 py-8">
      <AlertBubble className="min-w-[16rem] max-w-full break-words text-sm" detail={detail} icon={icon} level={level} title={title}>
        {children}
      </AlertBubble>
    </div>
  );
}
