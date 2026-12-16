/*
 * Exports:
 * - QuestionOption: one answer to a Question: `[value, label]` or `[value, label, hint]`.
 * - QuestionRange: a Question's continuous answer: bounds, step, starting value and shown unit.
 * - QuestionRow: a question's label, lock and answer pills; shared by Question and Options.
 * - Question: one labelled design question answered by option pills or a slider; its pick is synced under `id`, which
 *   `useVisVariant(id, ...)` or `useVisValue(id, ...)` in real components reads directly, so a mockup needs no glue
 *   between the question and what it changes; a dragged slider is followed live. The user locks a settled question,
 *   which shrinks it to its pick; its label drags into notes as a reference. Agent checks grade its options (or a slider's ends).
 * - QuestionGroup: lays out one story's questions, stacked or in a row, or shrunk to their current picks on one line.
 * - questionIds: the ids of the Questions a questions node holds, through fragments.
 * - useLockedCount: how many of the given question ids the user has locked.
 */
import { Children, createContext, Fragment, isValidElement, useCallback, useContext, useSyncExternalStore, type ReactNode } from "react";
import { visLockId } from "workbench-shared/workbench/vis/vis-contract";
import { ControlStateContext } from "../ui/control-state";
import IconButton from "../ui/IconButton";
import PressDragSlider from "../ui/PressDragSlider";
import RadioRow from "../ui/RadioRow";
import { sliderAccentColour } from "../ui/slider-colours";
import { LockIcon, UnlockIcon } from "../workbench/workbench-icons";
import { isAgentCheck, useVisState, visReferenceDragProps } from "./vis-bridge";
import { useVisGradeQuestion } from "./vis-grade";
import { previewVisValue } from "./vis-variants";

export type QuestionOption = readonly [value: string, label: ReactNode, hint?: string];

/** A continuous answer: the picked number is synced under the question's id; `unit` suffixes its shown value. */
export interface QuestionRange { min: number; max: number; step: number; initial: number; unit?: string }

type QuestionMode = "stack" | "row" | "line";

/** How questions draw: full in a stack (label may take a column) or a row, or shrunk to their picks on one line. */
const QuestionModeContext = createContext<QuestionMode>("stack");

function QuestionPick({ label, locked, picked }: { label: string; locked: boolean; picked: ReactNode }) {
  return (
    <span className="inline-flex items-baseline gap-1 whitespace-nowrap text-[0.8rem] leading-5">
      <span className="text-fg/muted">{label}</span>
      <span className="font-medium text-text">{picked}</span>
      {locked ? <LockIcon className="self-center text-fg/muted" size={12} /> : null}
    </span>
  );
}

/** One question in every mode: its label, its lock, and `children` as the answer control while it is open. */
function QuestionFrame({ children, id, kind, label, onLock, picked, stale }: {
  children: ReactNode;
  id: string;
  kind: "pills" | "slider";
  label: string;
  /** Stores the shown pick, so a question locked on its untouched default still reads back with one. */
  onLock: () => void;
  picked: ReactNode;
  /** A stored pick no option has any more; only the agent's checks show it. */
  stale?: string | null;
}) {
  const mode = useContext(QuestionModeContext);
  const [locked, setLocked] = useVisState(visLockId(id), false);
  const drag = { className: "cursor-grab select-none active:cursor-grabbing", ...visReferenceDragProps({ kind: "question", id, label }) };

  if (mode === "line") return <QuestionPick label={label} locked={locked} picked={picked} />;
  if (locked) {
    // One run of text, so a narrow column wraps it like a sentence.
    return (
      <div className="min-w-0 text-[0.8rem] leading-5">
        <span {...drag} className={`text-fg/muted ${drag.className}`}>{label}</span>{" "}
        <span className="font-medium text-text">{picked}</span>
        <IconButton
          className="-my-0.5 ml-0.5 align-middle"
          display="bare"
          label={`Unlock ${label}`}
          onClick={() => setLocked(false)}
          size="compact"
          tooltip="Unlock"
        >
          <LockIcon size={14} />
        </IconButton>
      </div>
    );
  }

  const column = mode === "stack";
  const lock = (
    <IconButton
      className="-my-0.5 opacity-55 hover:opacity-100"
      display="bare"
      label={`Lock ${label}`}
      onClick={() => { onLock(); setLocked(true); }}
      size="compact"
      tooltip="Lock this answer"
    >
      <UnlockIcon size={14} />
    </IconButton>
  );
  return (
    <div
      className={`
        flex min-w-0 flex-col gap-0.5
        ${column ? "@md/questions:grid @md/questions:grid-cols-[minmax(6rem,9rem)_1fr] @md/questions:gap-3" : ""}
        ${column && kind === "slider" ? "@md/questions:items-center" : ""}
        ${column && kind === "pills" ? "@md/questions:items-start" : ""}
        ${!column && kind === "slider" ? "min-w-48" : ""}
      `}
    >
      <span
        className={`
          flex items-center gap-0.5 text-[0.84rem] font-semibold leading-5 text-text
          ${column && kind === "pills" ? "@md/questions:pt-1.5" : ""}
        `}
      >
        <span {...drag}>{label}</span>
        {lock}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        {children}
        {stale && isAgentCheck() ? <span className="text-[0.78rem] text-danger">stale pick {JSON.stringify(stale)}: no option has this value</span> : null}
      </div>
    </div>
  );
}

export function QuestionRow({ id, label, onPick, options, picked, stale }: {
  id: string;
  label: string;
  onPick: (value: string) => void;
  options: readonly QuestionOption[];
  picked: string;
  stale?: string | null;
}) {
  return (
    <QuestionFrame
      id={id}
      kind="pills"
      label={label}
      onLock={() => onPick(picked)}
      picked={options.find(([value]) => value === picked)?.[1]}
      stale={stale}
    >
      <RadioRow
        ariaLabel={label}
        onChange={onPick}
        options={options.map(([value, title, hint]) => ({ value, label: title, tooltip: hint }))}
        size="comfortable"
        tooltipPlacement="top"
        value={picked}
        wrap
      />
    </QuestionFrame>
  );
}

function OptionsQuestion({ id, label, options }: { id: string; label: string; options: readonly QuestionOption[] }) {
  const [picked, setPicked] = useVisState(id, options[0]?.[0] ?? "");
  useVisGradeQuestion(id, { kind: "choice", values: options.map(([value]) => value), initial: options[0]?.[0] ?? "" });
  const shown = options.find(([value]) => value === picked)?.[0] ?? options[0]?.[0] ?? "";
  return <QuestionRow id={id} label={label} onPick={setPicked} options={options} picked={shown} stale={shown === picked ? null : picked} />;
}

function RangeQuestion({ id, label, range }: { id: string; label: string; range: QuestionRange }) {
  const [value, setValue] = useVisState(id, range.initial);
  useVisGradeQuestion(id, { kind: "range", values: [String(range.min), String(range.max)], initial: String(range.initial) });
  const decimals = String(range.step).split(".")[1]?.length ?? 0;
  const format = (next: number) => `${Number(next.toFixed(decimals))}${range.unit ?? ""}`;
  const preview = useCallback((next: number | null) => previewVisValue(id, next), [id]);
  return (
    <QuestionFrame id={id} kind="slider" label={label} onLock={() => setValue(value)} picked={format(value)}>
      <PressDragSlider
        colour={sliderAccentColour}
        format={format}
        label={label}
        max={range.max}
        min={range.min}
        onChange={setValue}
        onPreview={preview}
        presentation="inline"
        step={range.step}
        value={value}
        valueOptions={[range.min, range.max, range.max - range.step].map(format)}
      />
    </QuestionFrame>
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

export function questionIds(node: ReactNode): string[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode; id: string }>(child)) return [];
    if (child.type === Fragment) return questionIds(child.props.children);
    return child.type === Question ? [child.props.id] : [];
  });
}

const NO_SUBSCRIPTION = () => () => {};

export function useLockedCount(ids: readonly string[]): number {
  const store = useContext(ControlStateContext);
  const read = () => ids.filter(id => store?.get(visLockId(id)) === true).length;
  return useSyncExternalStore(store ? store.subscribe : NO_SUBSCRIPTION, read, read);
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
