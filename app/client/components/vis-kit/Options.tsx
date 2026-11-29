/*
 * Exports:
 * - QuestionOption: one answer to a Question: `[value, label]` or `[value, label, hint]`.
 * - Question: one labelled design question; its pick is synced under `id`, which `useVisVariant(id, ...)` in real
 *   components reads directly, so a mockup needs no glue between the question and what it changes.
 * - Questions: groups the questions one story is judged by: stacked, in a row above a mockup, or in a column beside
 *   one; narrow frames always stack.
 * - Option: one option of an Options set; its children are that option's full-size preview.
 * - default Options: a labelled question whose options are previews, showing one full-size preview at a time. The shown
 *   option is synced state (control id `id`, else `label`), so the user's pick survives the agent's edits and
 *   `wb vis read` returns it.
 */
import { Children, createContext, isValidElement, useContext, type ReactElement, type ReactNode } from "react";
import RadioRow from "../ui/RadioRow";
import { useVisState } from "./vis-bridge";

export type QuestionOption = readonly [value: string, label: ReactNode, hint?: string];

/** Whether a question sits in a stack, where its label may take a column, or in a row of questions. */
const QuestionFlowContext = createContext<"stack" | "row">("stack");

/** A question's label, beside its answers where a stack has room, else above them. */
function QuestionRow({ label, onPick, options, picked }: {
  label: string;
  onPick: (value: string) => void;
  options: readonly QuestionOption[];
  picked: string;
}) {
  const column = useContext(QuestionFlowContext) === "stack";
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

export function Question({ id, label, options }: {
  /** The control id, and the exploration id real components pass to `useVisVariant`. */
  id: string;
  label: string;
  options: readonly QuestionOption[];
}) {
  const [picked, setPicked] = useVisState(id, options[0]?.[0] ?? "");
  const shown = options.some(([value]) => value === picked) ? picked : options[0]?.[0] ?? "";
  return <QuestionRow label={label} onPick={setPicked} options={options} picked={shown} />;
}

/**
 * `row` lays questions side by side, for above a mockup; `side` stacks them in a column beside `mockup`. Both stack
 * vertically, questions first, in a narrow frame such as a phone, whatever was asked.
 */
export function Questions({ children, layout = "stack", mockup }: {
  children: ReactNode;
  layout?: "stack" | "row" | "side";
  /** With `side`, what the questions sit beside. */
  mockup?: ReactNode;
}) {
  const flow = layout === "row" ? "row" : "stack";
  const group = (
    <div className={`flex flex-col gap-3 ${flow === "row" ? "@md/questions:flex-row @md/questions:flex-wrap @md/questions:gap-x-8" : ""}`}>
      <QuestionFlowContext value={flow}>{children}</QuestionFlowContext>
    </div>
  );
  if (layout !== "side") return <div className="@container/questions">{group}</div>;
  return (
    <div className="@container/questions">
      <div className="flex flex-col gap-4 @2xl/questions:grid @2xl/questions:grid-cols-[1fr_minmax(13rem,17rem)] @2xl/questions:items-start">
        {/* Its own container, so the narrow column keeps labels above their answers. */}
        <div className="@container/questions min-w-0 @2xl/questions:order-last">{group}</div>
        <div className="min-w-0">{mockup}</div>
      </div>
    </div>
  );
}

interface OptionProps {
  children?: ReactNode;
  title: ReactNode;
  /** What `wb vis read` reports when this option is picked; defaults to a string title. */
  value?: string;
  /** A short note on what this option changes, shown on hover. */
  hint?: string;
}

/** Declares an option; Options reads its props and renders the picked one's children. */
export function Option(_props: OptionProps) {
  return null;
}

function valueOf({ title, value }: OptionProps) {
  if (value) return value;
  if (typeof title === "string") return title;
  throw new Error("An Option with a non-text title needs a value.");
}

export default function Options({ children, id, label }: {
  children: ReactNode;
  /** The control id; defaults to the label. Rename it only to reset the user's pick. */
  id?: string;
  /** The question the options answer, shown beside or above them. */
  label: string;
}) {
  const options = Children.toArray(children).filter((child): child is ReactElement<OptionProps> => isValidElement(child) && child.type === Option);
  const values = options.map(option => valueOf(option.props));
  const [picked, setPicked] = useVisState(id ?? label, values[0] ?? "");
  const shown = Math.max(0, values.indexOf(picked));
  return (
    <section aria-label={label} className="@container/questions flex flex-col gap-3" data-vis-options={id ?? label}>
      <QuestionRow
        label={label}
        onPick={setPicked}
        options={options.map((option, index) => [values[index]!, option.props.title, option.props.hint] as const)}
        picked={values[shown] ?? ""}
      />
      <div>{options[shown]?.props.children}</div>
    </section>
  );
}
