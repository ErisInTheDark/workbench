/*
 * Exports:
 * - Option: one option of an Options set; its children are that option's full-size preview.
 * - default Options: a labelled question whose options are previews, showing one full-size preview at a time in a
 *   mockup stage (previews laying out their own Stories bring their own), which is preview content (VisPreviewContext).
 *   The shown option is synced state (control id `id`, else `label`), so the user's pick survives the agent's edits and
 *   `wb vis read` returns it.
 */
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { QuestionGroup, QuestionRow } from "./Question";
import { useControlState } from "../ui/control-state";
import { holdsStories, MockupStage } from "./Story";
import { VisPreviewContext } from "./vis-bridge";
import { useVisGradeQuestion } from "./vis-grade";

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
  const [picked, setPicked] = useControlState(id ?? label, values[0] ?? "");
  useVisGradeQuestion(id ?? label, { kind: "previews", values, initial: values[0] ?? "" });
  const shown = Math.max(0, values.indexOf(picked));
  const preview = options[shown]?.props.children;
  return (
    <section aria-label={label} className="flex flex-col gap-3" data-vis-options={id ?? label}>
      <QuestionGroup mode="stack">
        <QuestionRow
          id={id ?? label}
          label={label}
          onPick={setPicked}
          options={options.map((option, index) => [values[index]!, option.props.title, option.props.hint] as const)}
          picked={values[shown] ?? ""}
          stale={values[shown] === picked ? null : picked}
        />
      </QuestionGroup>
      {holdsStories(preview) ? <div className="min-w-0">{preview}</div> : (
        <VisPreviewContext value={`the preview of option ${JSON.stringify(values[shown] ?? "")} of ${JSON.stringify(label)}`}>
          <MockupStage name={label}>{preview}</MockupStage>
        </VisPreviewContext>
      )}
    </section>
  );
}
