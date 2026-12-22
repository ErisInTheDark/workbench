/*
 * Exports:
 * - threadBubbleControlClassName: shared look for icon buttons in a bubble's hover row.
 * - default ThreadBubbleCopyButton: copy the explicit source Markdown of one aligned user bubble with shared feedback, followed by optional extra bubble actions; the row shows on hover/focus, or always on coarse touch when touchVisible; or the lone copy button for the timestamp row beneath the bubble.
 */
"use client";

import { useCallback, useEffect, useRef, type ReactNode } from "react";

import IconButton from "../../ui/IconButton";
import { CheckIcon, CopyIcon, WarningIcon } from "../workbench-icons";
import { bubbleCopyFeedbackController } from "./bubble-copy";

export const threadBubbleControlClassName = [
  "group inline-flex size-7 items-center justify-center rounded-full",
  "bg-[color-mix(in_srgb,var(--text)_4%,var(--bg))] [--fg-bg:color-mix(in_srgb,var(--text)_4%,var(--bg))] text-fg/muted",
  "transition-[background-color,color] duration-200",
  "hover:bg-[color-mix(in_srgb,var(--accent)_10%,var(--bg))] hover:text-accent",
  "focus-visible:bg-[color-mix(in_srgb,var(--accent)_10%,var(--bg))] focus-visible:text-accent focus-visible:outline-none",
  "motion-reduce:transition-colors",
].join(" ");

export default function ThreadBubbleCopyButton({
  actions,
  markdown,
  placement = "hover",
  side,
  touchVisible = false,
}: {
  /** Extra icon buttons shown in the same hover row, after copy; a `role="alert"` child keeps the row visible. */
  actions?: ReactNode;
  markdown: string;
  /** `hover` floats over the bubble's top edge; `stamp` is the lone copy button for the timestamp row beneath it. */
  placement?: "hover" | "stamp";
  side: "left" | "right";
  /** Keeps the row visible on coarse touch, where hover cannot reveal it, for actions that must stay findable like stopping a command. */
  touchVisible?: boolean;
}) {
  const unregisterRef = useRef<(() => void) | null>(null);
  const setButtonRef = useCallback((button: HTMLButtonElement | null) => {
    unregisterRef.current?.();
    unregisterRef.current = button
      ? bubbleCopyFeedbackController.register(button)
      : null;
  }, []);

  useEffect(() => () => {
    unregisterRef.current?.();
    unregisterRef.current = null;
  }, []);

  const copyMarkdown = useCallback((button: HTMLButtonElement) => {
    void bubbleCopyFeedbackController.copy(button, markdown);
  }, [markdown]);

  const hasMarkdown = Boolean(markdown.trim());
  if (!hasMarkdown && !actions) return null;
  if (placement === "stamp") {
    if (!hasMarkdown) return null;
    return (
      <IconButton
        ref={setButtonRef}
        className="group data-[thread-bubble-copy-state=copied]:text-success data-[thread-bubble-copy-state=failed]:text-danger"
        data-thread-bubble-copy-button="true"
        data-thread-bubble-copy-side={side}
        data-thread-bubble-copy-state="idle"
        display="hover-border"
        label="Copy message"
        onClick={(event) => { copyMarkdown(event.currentTarget); }}
        size="compact"
      >
        <CopyStateIcons size={14} />
      </IconButton>
    );
  }
  return (
    <div
      className={[
        "absolute top-0 z-[11] flex -translate-y-1/2 items-center gap-1 opacity-0 pointer-events-none",
        side === "left" ? "left-9" : "right-9",
        "transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)]",
        side === "left"
          ? "group-hover/thread-bubble:-translate-x-0.5 group-focus-within/thread-bubble:-translate-x-0.5"
          : "group-hover/thread-bubble:translate-x-0.5 group-focus-within/thread-bubble:translate-x-0.5",
        "group-hover/thread-bubble:translate-y-[calc(-50%-0.125rem)] group-hover/thread-bubble:opacity-100 group-hover/thread-bubble:pointer-events-auto",
        "group-focus-within/thread-bubble:translate-y-[calc(-50%-0.125rem)] group-focus-within/thread-bubble:opacity-100 group-focus-within/thread-bubble:pointer-events-auto",
        // An action failure stays readable after the pointer leaves.
        "has-[[role=alert]]:(opacity-100 pointer-events-auto)",
        touchVisible ? "coarse-touch:(opacity-100 pointer-events-auto)" : "",
        "motion-reduce:!translate-x-0 motion-reduce:!translate-y-[-50%] motion-reduce:transition-opacity",
      ].join(" ")}
      data-thread-bubble-controls={side}
    >
      {hasMarkdown ? <button
        ref={setButtonRef}
        type="button"
        aria-label="Copy message"
        className={`${threadBubbleControlClassName} data-[thread-bubble-copy-state=copied]:text-success data-[thread-bubble-copy-state=failed]:text-danger`}
        data-thread-bubble-copy-button="true"
        data-thread-bubble-copy-side={side}
        data-thread-bubble-copy-state="idle"
        onClick={(event) => {
          copyMarkdown(event.currentTarget);
        }}
      >
        <CopyStateIcons size={16} />
      </button> : null}
      {actions}
    </div>
  );
}

function CopyStateIcons({ size }: { size: 14 | 16 }) {
  return (
    <>
      <span className="block group-data-[thread-bubble-copy-state=copied]:hidden group-data-[thread-bubble-copy-state=failed]:hidden">
        <CopyIcon size={size} />
      </span>
      <span className="hidden group-data-[thread-bubble-copy-state=copied]:block">
        <CheckIcon size={size} />
      </span>
      <span className="hidden group-data-[thread-bubble-copy-state=failed]:block">
        <WarningIcon size={size} />
      </span>
    </>
  );
}
