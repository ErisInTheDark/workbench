/*
 * Exports:
 * - QuestionOption: one answer to a Question: `[value, label]` or `[value, label, hint]`.
 * - QuestionRow: a question's label and its answer pills; shared by Question and Options.
 * - Question: one labelled design question; its pick is synced under `id`, which `useVisVariant(id, ...)` in real
 *   components reads directly, so a mockup needs no glue between the question and what it changes.
 * - QuestionGroup: lays out one story's questions, stacked or in a row, or shrunk to their current picks on one line.
 * - questionCount: how many Questions a questions node holds, through fragments.
 */
import { Children, createContext, Fragment, isValidElement, useContext, type ReactNode } from "react";
import RadioRow from "../ui/RadioRow";
import { useVisState } from "./vis-bridge";

export type QuestionOption = readonly [value: string, label: ReactNode, hint?: string];

type QuestionMode = "stack" | "row" | "line";

/** How questions draw: full in a stack (label may take a column) or a row, or shrunk to their picks on one line. */
const QuestionModeContext = createContext<QuestionMode>("stack");

export function QuestionRow({ label, onPick, options, picked }: {
  label: string;
  onPick: (value: string) => void;
  options: readonly QuestionOption[];
  picked: string;
}) {
  const column = useContext(QuestionModeContext) === "stack";
  return (
    <div
      className={`
        flex min-w-0 flex-col gap-0.5
        ${column ? "@md/questions:grid @md/questions:grid-cols-[minmax(6rem,9rem)_1fr] @md/questions:items-start @md/questions:gap-3" : ""}
      `}
    >
      <span className={`text-[0.84rem] font-semibold leading-5 text-text ${column ? "@md/questions:pt-1.5" : ""}`}>{label}</span>
      <RadioRow
        ariaLabel={label}
        onChange={onPick}
        options={options.map(([value, title, hint]) => ({ value, label: title, tooltip: hint }))}
        size="comfortable"
        value={picked}
        wrap
      />
    </div>
  );
}

function QuestionPick({ label, picked }: { label: string; picked: ReactNode }) {
  return (
    <span className="inline-flex items-baseline gap-1 whitespace-nowrap text-[0.8rem] leading-5">
      <span className="text-fg/muted">{label}</span>
      <span className="font-medium text-text">{picked}</span>
    </span>
  );
}

export function Question({ id, label, options }: {
  /** The control id, and the exploration id real components pass to `useVisVariant`. */
  id: string;
  label: string;
  options: readonly QuestionOption[];
}) {
  const mode = useContext(QuestionModeContext);
  const [picked, setPicked] = useVisState(id, options[0]?.[0] ?? "");
  const shown = options.find(([value]) => value === picked) ?? options[0];
  if (mode === "line") return <QuestionPick label={label} picked={shown?.[1]} />;
  return <QuestionRow label={label} onPick={setPicked} options={options} picked={shown?.[0] ?? ""} />;
}

export function QuestionGroup({ children, mode }: { children: ReactNode; mode: QuestionMode }) {
  const layout = {
    stack: "flex flex-col gap-3",
    row: "flex flex-col gap-3 @md/questions:flex-row @md/questions:flex-wrap @md/questions:gap-x-8",
    line: "flex flex-wrap gap-x-4 gap-y-0.5",
  }[mode];
  // Shrunk picks sit inline in a summary line, where a size container would collapse to zero width.
  if (mode === "line") {
    return <div className={`min-w-[min(100%,14rem)] flex-1 ${layout}`}><QuestionModeContext value={mode}>{children}</QuestionModeContext></div>;
  }
  return (
    <div className="@container/questions min-w-0">
      <div className={layout}>
        <QuestionModeContext value={mode}>{children}</QuestionModeContext>
      </div>
    </div>
  );
}

export function questionCount(node: ReactNode): number {
  return Children.toArray(node).reduce<number>((count, child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return count;
    if (child.type === Fragment) return count + questionCount(child.props.children);
    return count + (child.type === Question ? 1 : 0);
  }, 0);
}
