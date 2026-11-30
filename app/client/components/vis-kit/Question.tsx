/*
 * Exports:
 * - QuestionOption: one answer to a Question: `[value, label]` or `[value, label, hint]`.
 * - QuestionRange: a Question's continuous answer: bounds, step, starting value and shown unit.
 * - QuestionRow: a question's label and its answer pills; shared by Question and Options.
 * - Question: one labelled design question answered by option pills or a slider; its pick is synced under `id`, which
 *   `useVisVariant(id, ...)` or `useVisValue(id, ...)` in real components reads directly, so a mockup needs no glue
 *   between the question and what it changes.
 * - QuestionGroup: lays out one story's questions, stacked or in a row, or shrunk to their current picks on one line.
 * - questionCount: how many Questions a questions node holds, through fragments.
 */
import { Children, createContext, Fragment, isValidElement, useContext, type ReactNode } from "react";
import PressDragSlider from "../ui/PressDragSlider";
import RadioRow from "../ui/RadioRow";
import { sliderAccentColour } from "../ui/slider-colours";
import { useVisState } from "./vis-bridge";

export type QuestionOption = readonly [value: string, label: ReactNode, hint?: string];

/** A continuous answer: the picked number is synced under the question's id; `unit` suffixes its shown value. */
export interface QuestionRange { min: number; max: number; step: number; initial: number; unit?: string }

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
        tooltipPlacement="top"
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

function OptionsQuestion({ id, label, options }: { id: string; label: string; options: readonly QuestionOption[] }) {
  const mode = useContext(QuestionModeContext);
  const [picked, setPicked] = useVisState(id, options[0]?.[0] ?? "");
  const shown = options.find(([value]) => value === picked) ?? options[0];
  if (mode === "line") return <QuestionPick label={label} picked={shown?.[1]} />;
  return <QuestionRow label={label} onPick={setPicked} options={options} picked={shown?.[0] ?? ""} />;
}

function RangeQuestion({ id, label, range }: { id: string; label: string; range: QuestionRange }) {
  const mode = useContext(QuestionModeContext);
  const [value, setValue] = useVisState(id, range.initial);
  const decimals = String(range.step).split(".")[1]?.length ?? 0;
  const format = (next: number) => `${Number(next.toFixed(decimals))}${range.unit ?? ""}`;
  if (mode === "line") return <QuestionPick label={label} picked={format(value)} />;
  const column = mode === "stack";
  return (
    <div className={`
      flex min-w-0 flex-col gap-0.5
      ${column ? "@md/questions:grid @md/questions:grid-cols-[minmax(6rem,9rem)_1fr] @md/questions:items-center @md/questions:gap-3" : "min-w-48"}
    `}>
      <span className="text-[0.84rem] font-semibold leading-5 text-text">{label}</span>
      <PressDragSlider
        colour={sliderAccentColour}
        format={format}
        label={label}
        max={range.max}
        min={range.min}
        onChange={setValue}
        presentation="inline"
        step={range.step}
        value={value}
        valueOptions={[range.min, range.max, range.max - range.step].map(format)}
      />
    </div>
  );
}

export function Question({ id, label, ...answers }: {
  /** The control id, and the exploration id real components pass to `useVisVariant` or `useVisValue`. */
  id: string;
  label: string;
} & ({ options: readonly QuestionOption[] } | { range: QuestionRange })) {
  return "range" in answers
    ? <RangeQuestion id={id} label={label} range={answers.range} />
    : <OptionsQuestion id={id} label={label} options={answers.options} />;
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
