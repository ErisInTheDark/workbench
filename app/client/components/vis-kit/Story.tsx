/*
 * Exports:
 * - holdsStories: whether a node lays out Stories itself, so a wrapper must not frame it as one mockup.
 * - MockupStage: the dashed frame around a story's or an Options preview's product surface, set apart from the vis; agent
 *   checks grade what each option visibly changes inside it.
 * - default Story: one user story of a mockup, folding under its caption (whose title the user drags into notes as a
 *   reference): its collapsible design questions, its collapsible tuning sliders, then its mockup stage.
 */
import { Children, Fragment, isValidElement, type ReactNode } from "react";
import Disclosure from "../ui/Disclosure";
import { QuestionGroup, questionIds, useLockedCount } from "./Question";
import { useVisState, visReferenceDragProps } from "./vis-bridge";
import { useVisGradeStage } from "./vis-grade";

/** Whether a node lays out Stories itself (through fragments), so it brings its own stages. */
export function holdsStories(node: ReactNode): boolean {
  return Children.toArray(node).some(child => isValidElement<{ children?: ReactNode }>(child)
    && (child.type === Story || (child.type === Fragment && holdsStories(child.props.children))));
}

/** `name` is what an agent's grade calls this stage. */
export function MockupStage({ children, name }: { children: ReactNode; name: string }) {
  return <div className="min-w-0 rounded-2xl border-2 border-dashed border-fg/15 p-4" ref={useVisGradeStage(name)}>{children}</div>;
}

/** How many controls a group has, and how many of them the user locked. */
function tally(noun: "question" | "slider", count: number, locked: number) {
  if (!locked) return count === 1 ? `1 ${noun}` : `${count} ${noun}s`;
  return count === locked ? `${locked} locked` : `${count - locked} open · ${locked} locked`;
}

/**
 * Opens and closes by itself; closed, each control shrinks to its pick on one line. Design questions start open;
 * tuning sliders start closed, so a long run of them never buries the design picks.
 */
function StoryQuestions({ id, kind, layout, questions }: {
  id: string;
  kind: "questions" | "tuning";
  layout: "row" | "stack";
  questions: ReactNode;
}) {
  const [open, setOpen] = useVisState(`story-${kind}:${id}`, kind === "questions");
  const ids = questionIds(questions);
  const count = tally(kind === "questions" ? "question" : "slider", ids.length, useLockedCount(ids));
  const heading = kind === "tuning" ? `tuning · ${count}` : count;
  return (
    <Disclosure
      onToggle={event => setOpen(event.currentTarget.open)}
      open={open}
      summaryClassName="items-start! [&>svg]:mt-0.5"
      summary={
        <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">
          <span className="whitespace-nowrap py-0.5 text-[0.8rem] font-semibold uppercase leading-5 tracking-wider">{heading}</span>
          {open ? null : <QuestionGroup mode="line">{questions}</QuestionGroup>}
        </div>
      }
      contentClassName="pt-2 pl-6.5"
    >
      <QuestionGroup mode={layout}>{questions}</QuestionGroup>
    </Disclosure>
  );
}

export default function Story({ children, description, id, layout = "stack", questions, title, tuning }: {
  /** The mockup: real surfaces with fake data. */
  children: ReactNode;
  /** The user story this mockup serves. */
  description?: ReactNode;
  /** Keys the story's synced collapse state; defaults to a string title. */
  id?: string;
  /** `row` lays questions side by side above the mockup; `side` puts them in a column beside it. Narrow frames stack. */
  layout?: "stack" | "row" | "side";
  /** The `Question`s this story is judged by; share ids across stories so a pick anywhere switches every one. */
  questions?: ReactNode;
  title: string;
  /** Range `Question`s for every spacing and size of the touched surface; shared ids like `questions`. */
  tuning?: ReactNode;
}) {
  const panel = questions || tuning ? (
    <div className="flex min-w-0 flex-col gap-2">
      {questions ? <StoryQuestions id={id ?? title} kind="questions" layout={layout === "row" ? "row" : "stack"} questions={questions} /> : null}
      {tuning ? <StoryQuestions id={id ?? title} kind="tuning" layout="row" questions={tuning} /> : null}
    </div>
  ) : null;
  return (
    <section aria-label={title} className="p-4">
      <Disclosure
        contentClassName="flex flex-col gap-3 pt-3"
        defaultOpen
        stateId={`story:${id ?? title}`}
        // The chevron hangs in the section's padding, so the title lines up with the stage below it.
        summaryClassName="-ml-4 items-start! gap-0! [&>svg]:mt-1.5"
        summary={
          <header>
            <h2
              className="cursor-grab select-none text-lg font-semibold text-text active:cursor-grabbing"
              {...visReferenceDragProps({ kind: "story", id: id ?? title, label: title })}
            >
              {title}
            </h2>
            {description ? <p className="mt-0.5 text-sm text-fg/muted">{description}</p> : null}
          </header>
        }
      >
        {layout === "side" && panel ? (
          <div className="@container/story">
            <div className="flex flex-col gap-4 @2xl/story:grid @2xl/story:grid-cols-[1fr_minmax(13rem,17rem)] @2xl/story:items-start">
              <div className="min-w-0 @2xl/story:order-last">{panel}</div>
              <MockupStage name={title}>{children}</MockupStage>
            </div>
          </div>
        ) : (
          <>
            {panel}
            <MockupStage name={title}>{children}</MockupStage>
          </>
        )}
      </Disclosure>
    </section>
  );
}
