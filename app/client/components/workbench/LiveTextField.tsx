/*
 * Exports:
 * - liveRowClassNames: geometry of list rows built from live text fields: the row, its leading marker, its text and hover-revealed
 *   row buttons, so lists like todos and provider models line up the same way.
 * - InlineTextField: a plain text field where Enter or leaving commits and Escape reverts.
 * - default LiveTextField: a stored value that is always its own editor, so focusing never swaps layout; leaving saves a changed,
 *   trimmed value.
 */
"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import PlaintextEditable, { threadPlaintextEditableClassName } from "./thread-view/PlaintextEditable";

const textClassName = "min-w-0 flex-1 py-1 text-[0.86em] leading-[1.6] text-text";

export const liveRowClassNames = {
  /** Marks a field as editable text inside a row of mixed content. */
  dotted: "border-b border-dotted border-text/35 hover:border-text/55 focus:border-solid focus:border-text/60",
  row: "group/row flex min-w-0 items-start gap-1 rounded-[0.6rem] px-1 transition-colors",
  // One text line tall (0.86em at 1.6 leading, plus its padding), so markers centre on the first line.
  marker: "flex h-[calc(1.376em+0.5rem)] min-w-7 shrink-0 items-center justify-center text-fg/muted",
  text: textClassName,
  reveal: "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 coarse-touch:opacity-100",
};

export function InlineTextField({ ariaLabel, autoFocus, className = "", draft, fit = false, onCommit, onDraft, onEnter, onFocus, onRevert, placeholder, spellCheck = true }: {
  ariaLabel: string;
  autoFocus?: boolean;
  /** Added to the field's own text styling. */
  className?: string;
  /** Size to the text instead of filling the row. */
  fit?: boolean;
  draft: string;
  /** Leaving the field. */
  onCommit: () => void;
  onDraft: (text: string) => void;
  /** Replaces leaving the field on Enter. */
  onEnter?: () => void;
  onFocus?: () => void;
  onRevert: () => void;
  placeholder: string;
  spellCheck?: boolean;
}) {
  const reverting = useRef(false);
  return (
    <div className={fit ? "min-w-[4ch] max-w-full shrink" : "min-w-0 flex-1"} onFocus={onFocus}>
      <PlaintextEditable
        ariaLabel={ariaLabel}
        autoFocus={autoFocus}
        className={`${threadPlaintextEditableClassName} ${textClassName} whitespace-pre-wrap break-words outline-none ${className}`}
        onBlur={() => {
          if (reverting.current) reverting.current = false;
          else onCommit();
        }}
        onChange={onDraft}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          if (event.key === "Escape") {
            reverting.current = true;
            onRevert();
            event.currentTarget.blur();
            return;
          }
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (onEnter) onEnter();
          else event.currentTarget.blur();
        }}
        placeholder={placeholder}
        spellCheck={spellCheck}
        value={draft}
      />
    </div>
  );
}

export default function LiveTextField({ ariaLabel, className, fit, onSave, placeholder, spellCheck, value }: {
  ariaLabel: string;
  className?: string;
  fit?: boolean;
  onSave: (text: string) => void;
  placeholder: string;
  spellCheck?: boolean;
  value: string;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  // Observed changes replace the draft only while it is not being edited.
  useEffect(() => { if (!focused) setDraft(value); }, [focused, value]);
  return (
    <InlineTextField
      ariaLabel={ariaLabel}
      className={className}
      draft={draft}
      fit={fit}
      onCommit={() => {
        setFocused(false);
        const text = draft.trim();
        if (text !== value.trim()) onSave(text);
      }}
      onDraft={setDraft}
      onFocus={() => setFocused(true)}
      onRevert={() => {
        setFocused(false);
        setDraft(value);
      }}
      placeholder={placeholder}
      spellCheck={spellCheck}
    />
  );
}
