/*
 * Exports:
 * - QuestionOption: one answer to a Question: `[value, label]` or `[value, label, hint]`.
 * - QuestionRange: a Question's continuous answer: bounds, step, starting value and shown unit.
 * - QuestionDisplay: whether an options question offers pills or one dropdown menu.
 * - QuestionRow: a question's label, lock and answer pills or dropdown, whose options middle-click marks (and unmarks)
 *   for removal next round; shared by Question and Options.
 * - Question: one labelled design question answered by option pills, a dropdown or a slider; its pick is synced under `id`, which
 *   `useVisVariant(id, ...)` or `useVisValue(id, ...)` in real components reads directly, so a mockup needs no glue
 *   between the question and what it changes; a dragged slider is followed live. The user locks a settled question,
 *   which shrinks it to its pick; its label drags into notes as a reference. Agent checks grade its options (or a slider's ends).
 * - QuestionSection/questionSectionStateId: a titled, independently folding group of a story's questions, and the id its
 *   synced open state lives under, so a vis can open or close it when a pick changes.
 * - QuestionGroup: lays out one story's questions, stacked or in a row, or shrunk to their current picks on one line.
 * - questionIds: the ids of the Questions a questions node holds, through fragments.
 * - questionOptions: the id, label and option values of each options Question a questions node holds, for agent sheets.
 * - useLockedCount: how many of the given question ids the user has locked.
 */
import { Children, createContext, Fragment, isValidElement, useCallback, useContext, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { visLockId, visRemovalId } from "workbench-shared/workbench/vis/vis-contract";
import { ControlStateContext } from "../ui/control-state";
import Disclosure from "../ui/Disclosure";
import IconButton from "../ui/IconButton";
import PressDragMenu from "../ui/PressDragMenu";
import PressDragSlider from "../ui/PressDragSlider";
import RadioRow from "../ui/RadioRow";
import { sliderAccentColour } from "../ui/slider-colours";
import { ChevronDownIcon, LockIcon, UnlockIcon } from "../workbench/workbench-icons";
import { useControlState } from "../ui/control-state";
import { isAgentCheck, visReferenceDragProps } from "./vis-bridge";
import { useVisGradeQuestion } from "./vis-grade";
import { previewVisValue } from "./vis-variants";

export type QuestionOption = readonly [value: string, label: ReactNode, hint?: string];

/** A continuous answer: the picked number is synced under the question's id; `unit` suffixes its shown value. */
export interface QuestionRange { min: number; max: number; step: number; initial: number; unit?: string }

type QuestionMode = "stack" | "row" | "line";

/** How an options question offers its answers: pills, or one dropdown for long lists. */
export type QuestionDisplay = "pills" | "menu";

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
  const [locked, setLocked] = useControlState(visLockId(id), false);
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

/** A long option list as one dropdown: the trigger names the pick, the real drag menu lists every option with its hint. */
function QuestionMenu({ label, onPick, options, picked }: {
  label: string;
  onPick: (value: string) => void;
  options: readonly QuestionOption[];
  picked: string;
}) {
  return (
    <PressDragMenu
      align="start"
      items={options.map(([value, title, hint]) => ({
        id: value,
        checked: value === picked,
        content: <span className="flex min-w-0 flex-col">
          <span>{title}</span>
          {hint ? <span className="text-[0.78rem] text-fg/muted">{hint}</span> : null}
        </span>,
      }))}
      label={label}
      onSelect={onPick}
      tooltip={null}
      triggerAppearance="plain"
      triggerClassName="self-start rounded-full bg-fg/6 px-3 py-1 text-[0.84rem] font-medium text-text hover:bg-fg/10"
    >
      <span className="flex items-center gap-1">
        {options.find(([value]) => value === picked)?.[1]}
        <ChevronDownIcon size={14} />
      </span>
    </PressDragMenu>
  );
}

export function QuestionRow({ display = "pills", id, label, onPick, options, picked, stale }: {
  /** `menu` lists the options in a dropdown instead of pills, for long lists. */
  display?: QuestionDisplay;
  id: string;
  label: string;
  onPick: (value: string) => void;
  options: readonly QuestionOption[];
  picked: string;
  stale?: string | null;
}) {
  const [removed, setRemoved] = useControlState<string[]>(visRemovalId(id), []);
  const marked = options.map(([value, title, hint]): QuestionOption => [
    value, removed.includes(value) ? <span className="line-through opacity-45">{title}</span> : title, hint,
  ]);
  /** Middle-click toggles an option's removal mark: a pill by its place in the row, a dropdown row by its id, the dropdown's trigger its pick. */
  const toggleRemoval = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 1 || !(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>("[data-menu-row]")?.dataset.menuRow;
    const trigger = event.target.closest("[aria-haspopup]");
    const pill = event.target.closest("[role=radio]");
    const pills = [...event.currentTarget.querySelectorAll("[role=radio]")];
    const value = row ?? (trigger && event.currentTarget.contains(trigger) ? picked : pill ? options[pills.indexOf(pill)]?.[0] : undefined);
    if (value === undefined) return;
    event.preventDefault();
    setRemoved(removed.includes(value) ? removed.filter(entry => entry !== value) : [...removed, value]);
  };
  return (
    <QuestionFrame
      id={id}
      kind="pills"
      label={label}
      onLock={() => onPick(picked)}
      picked={marked.find(([value]) => value === picked)?.[1]}
      stale={stale}
    >
      {/* Middle-press would start autoscroll; the click it ends in toggles the mark. */}
      <div className="contents" onAuxClick={toggleRemoval} onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}>
        {display === "menu" ? <QuestionMenu label={label} onPick={onPick} options={marked} picked={picked} /> : <RadioRow
          ariaLabel={label}
          onChange={onPick}
          options={marked.map(([value, title, hint]) => ({ value, label: title, tooltip: hint }))}
          size="comfortable"
          tooltipPlacement="top"
          value={picked}
          wrap
        />}
      </div>
    </QuestionFrame>
  );
}

function OptionsQuestion({ display, id, label, options }: { display?: QuestionDisplay; id: string; label: string; options: readonly QuestionOption[] }) {
  const [picked, setPicked] = useControlState(id, options[0]?.[0] ?? "");
  useVisGradeQuestion(id, { kind: "choice", values: options.map(([value]) => value), initial: options[0]?.[0] ?? "" });
  const shown = options.find(([value]) => value === picked)?.[0] ?? options[0]?.[0] ?? "";
  return <QuestionRow display={display} id={id} label={label} onPick={setPicked} options={options} picked={shown} stale={shown === picked ? null : picked} />;
}

function RangeQuestion({ id, label, range }: { id: string; label: string; range: QuestionRange }) {
  const [value, setValue] = useControlState(id, range.initial);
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
} & ({ options: readonly QuestionOption[]; display?: QuestionDisplay } | { range: QuestionRange })) {
  return "range" in answers
    ? <RangeQuestion id={id} label={label} range={answers.range} />
    : <OptionsQuestion display={answers.display} id={id} label={label} options={answers.options} />;
}

/**
 * A titled group of a story's questions that folds on its own; its open state syncs under `question-section:<id>`, so
 * the user's toggles survive edits and the vis may open or close it (`useVisState`) in response to a pick. Shrunk to
 * picks on one line, it draws only its questions.
 */
export function QuestionSection({ children, id, label, defaultOpen = true }: {
  children: ReactNode;
  id: string;
  label: string;
  defaultOpen?: boolean;
}) {
  const mode = useContext(QuestionModeContext);
  const [open, setOpen] = useControlState(questionSectionStateId(id), defaultOpen);
  if (mode === "line") return <>{children}</>;
  // Folded questions stay mounted, so the page still reads every control it has and a read keeps their state.
  return (
    <Disclosure
      contentClassName="pt-2"
      keepMounted
      onToggle={event => setOpen(event.currentTarget.open)}
      open={open}
      summary={<span className="text-[0.8rem] font-semibold text-fg/muted">{label}</span>}
    >
      <div className="flex flex-col gap-3">{children}</div>
    </Disclosure>
  );
}

/** The synced open state of a QuestionSection. */
export function questionSectionStateId(id: string) {
  return `question-section:${id}`;
}

type QuestionProps = Parameters<typeof Question>[0];

function questionElements(node: ReactNode): QuestionProps[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return [];
    if (child.type === Fragment || child.type === QuestionSection) return questionElements(child.props.children);
    return child.type === Question ? [child.props as QuestionProps] : [];
  });
}

export function questionIds(node: ReactNode): string[] {
  return questionElements(node).map(question => question.id);
}

/** Each options Question a questions node holds, through fragments and sections: its id, label and option values; sliders are left out. */
export function questionOptions(node: ReactNode): Array<{ id: string; label: string; values: string[] }> {
  return questionElements(node).flatMap(question => "options" in question
    ? [{ id: question.id, label: question.label, values: question.options.map(([value]) => value) }]
    : []);
}

const NO_SUBSCRIPTION = () => () => {};

export function useLockedCount(ids: readonly string[]): number {
  const store = useContext(ControlStateContext);
  const read = () => ids.filter(id => store?.get(visLockId(id)) === true).length;
  const subscribe = useCallback((listener: () => void) => store?.subscribe(listener) ?? NO_SUBSCRIPTION(), [store]);
  return useSyncExternalStore(subscribe, read, read);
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
