/*
 * Exports:
 * - holdsStories: whether a node lays out Stories itself, so a wrapper must not frame it as one mockup.
 * - MockupStage: the dashed box around an Options preview's product surface, set apart from the vis; agent checks grade
 *   what each option visibly changes inside it, as they do inside a story's framed preview.
 * - StoryState: one moment of a story's mockup that only interaction reaches, shown inert as its own tab beside the demo.
 * - default Story: one user story of a mockup, one per page: a heading (whose title the user drags into notes as a
 *   reference) between previous and next buttons and a story picker, its collapsible design questions, tuning sliders and
 *   Demo · state tabs, then its edge-to-edge preview; `side` puts all of those in a column right of the preview. Agent
 *   checks see every story at once; a sheet frame sees only its focused one's preview; other pages keep the stories they
 *   don't show mounted as hidden controls. Each story's section carries what agent sheets vary: its questions' options and
 *   its states. Its preview is preview content (VisPreviewContext).
 */
import { Children, Fragment, isValidElement, useLayoutEffect, type ReactNode } from "react";
import Disclosure from "../ui/Disclosure";
import PressDragMenu from "../ui/PressDragMenu";
import PrimaryButton from "../ui/PrimaryButton";
import Tabs, { Tab } from "../ui/Tabs";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "../workbench/workbench-icons";
import { QuestionGroup, questionIds, questionOptions, useLockedCount } from "./Question";
import { useControlState } from "../ui/control-state";
import { isAgentCheck, visFocus, VisPreviewContext, visReferenceDragProps } from "./vis-bridge";
import { useVisGradeStage } from "./vis-grade";
import { VIS_STORY_CONTROL_ID, visStoryViewId } from "workbench-shared/workbench/vis/vis-contract";
import { currentVisStory, registerVisStory, stepVisStory, useVisStories } from "./vis-stories";
import VisViewportFrame from "./VisViewportFrame";

/** Whether a node lays out Stories itself (through fragments), so it brings its own stages. */
export function holdsStories(node: ReactNode): boolean {
  return Children.toArray(node).some(child => isValidElement<{ children?: ReactNode }>(child)
    && (child.type === Story || (child.type === Fragment && holdsStories(child.props.children))));
}

/** `name` is what an agent's grade calls this stage. Static too, so skill chat components render it as markup. */
export function MockupStage({ children, name }: { children: ReactNode; name: string }) {
  return <div className="min-w-0 rounded-2xl border-2 border-dashed border-fg/15 p-4" ref={useVisGradeStage(name)}>{children}</div>;
}

/** A story's preview in its own viewport frame, so menus and tooltips stay inside it; `className` draws its edges. */
function FramedStage({ act, children, className, inert = false, name }: {
  act?: StoryState["act"]; children: ReactNode; className: string; inert?: boolean; name: string;
}) {
  return (
    <div className={`min-w-0 ${className}`}>
      <VisViewportFrame act={act} frameRef={useVisGradeStage(name)} inert={inert} title={name}>
        <div className="p-4">{children}</div>
      </VisViewportFrame>
    </div>
  );
}

/**
 * A moment such as an open menu, a hover card or a drag in progress, drawn inert so nothing the user does changes it.
 * `render` replaces the demo mockup for it; `act` instead runs once on a fresh demo mockup's frame body after its content
 * settles, putting it into that moment (clicks and dispatched events work there; focus does not).
 */
export interface StoryState {
  name: string;
  render?: ReactNode;
  act?: (stage: HTMLElement) => void;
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
  const [open, setOpen] = useControlState(`story-${kind}:${id}`, kind === "questions");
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

/** Previous and next, then a list of every story; drawn only once the vis has more than one story to move between. */
function StoryPager({ current, children }: { current: string; children: ReactNode }) {
  const stories = useVisStories();
  const [, setStory] = useControlState<string | null>(VIS_STORY_CONTROL_ID, null);
  if (stories.length < 2) return <div className="min-w-0">{children}</div>;
  const step = (delta: number) => setStory(stepVisStory(stories, current, delta));
  return (
    <div className="flex items-center gap-3">
      <PrimaryButton aria-label="Previous story" onClick={() => step(-1)} shape="circle"><ChevronLeftIcon size={18} /></PrimaryButton>
      <div className="min-w-0 flex-1">{children}</div>
      <PrimaryButton aria-label="Next story" onClick={() => step(1)} shape="circle"><ChevronRightIcon size={18} /></PrimaryButton>
      <PressDragMenu
        align="end"
        items={stories.map(story => ({ id: story.id, content: story.title, checked: story.id === current }))}
        label="Choose a story"
        onSelect={setStory}
        tooltip="Choose a story"
        triggerAppearance="plain"
        triggerClassName={PrimaryButton.className("circle")}
      >
        <PrimaryButton.Face><ChevronDownIcon size={18} /></PrimaryButton.Face>
      </PressDragMenu>
    </div>
  );
}

/** The state the synced view tab names, or null for the demo; a stored name no state has any more shows the demo. */
function useStoryState(id: string, states: readonly StoryState[]) {
  const [view, setView] = useControlState<string | null>(visStoryViewId(id), null);
  return { state: states.find(candidate => candidate.name === view) ?? null, setView };
}

function StoryViewTabs({ id, states }: { id: string; states: readonly StoryState[] }) {
  const { state, setView } = useStoryState(id, states);
  return (
    <Tabs className="flex flex-wrap gap-1" label="Story views">
      <Tab as="button" onClick={() => setView(null)} selected={!state} variant="inline">Demo</Tab>
      {states.map(candidate => (
        <Tab as="button" key={candidate.name} onClick={() => setView(candidate.name)} selected={state === candidate} variant="inline">{candidate.name}</Tab>
      ))}
    </Tabs>
  );
}

/**
 * The demo, playable, or the picked state, inert; a state's frame mounts fresh (keyed by name) so its `act` runs on an
 * untouched mockup. Vis files pass inline acts, which the frame runs once, never again on later renders.
 */
function StoryStage({ children, className, id, states, title }: {
  children: ReactNode; className: string; id: string; states: readonly StoryState[]; title: string;
}) {
  const { state } = useStoryState(id, states);
  const preview = `the preview of story ${JSON.stringify(title)}${state ? ` (state ${JSON.stringify(state.name)})` : ""}`;
  return (
    <VisPreviewContext value={preview}>
      {state ? (
        <FramedStage act={state.render === undefined ? state.act : undefined} className={className} inert key={state.name} name={title}>
          {state.render === undefined ? children : state.render}
        </FramedStage>
      ) : <FramedStage className={className} name={title}>{children}</FramedStage>}
    </VisPreviewContext>
  );
}

export default function Story({ children, description, id, layout = "stack", questions, states, title, tuning }: {
  /** The mockup: real surfaces with fake data. */
  children: ReactNode;
  /** The user story this mockup serves. */
  description?: ReactNode;
  /** Keys the story's synced state and agent checks' story picks; defaults to the title. */
  id?: string;
  /** `row` lays questions side by side above the mockup; `side` puts them in a column beside it. Narrow frames stack. */
  layout?: "stack" | "row" | "side";
  /** The `Question`s this story is judged by; share ids across stories so a pick anywhere switches every one. */
  questions?: ReactNode;
  /** Moments only interaction reaches, each a tab beside the playable demo; agent sheets show every one. */
  states?: readonly StoryState[];
  title: string;
  /** Range `Question`s for every spacing and size of the touched surface; shared ids like `questions`. */
  tuning?: ReactNode;
}) {
  const storyId = id ?? title;
  useLayoutEffect(() => registerVisStory({ id: storyId, title }), [storyId, title]);
  const stories = useVisStories();
  const [stored] = useControlState<string | null>(VIS_STORY_CONTROL_ID, null);
  const focus = visFocus();
  const current = focus ?? currentVisStory(stories, stored);
  const views = states ?? [];
  // An agent's whole-page check stacks every story, so its grade and its sheet layout see all of them. Elsewhere a story
  // not shown keeps its controls mounted, hidden, so every page reads every control it has; a sheet frame draws only its own.
  if (current !== storyId && !(isAgentCheck() && focus === null)) {
    if (focus !== null) return null;
    return (
      <div hidden>
        {questions ? <StoryQuestions id={storyId} kind="questions" layout="stack" questions={questions} /> : null}
        {tuning ? <StoryQuestions id={storyId} kind="tuning" layout="row" questions={tuning} /> : null}
        {views.length ? <StoryViewTabs id={storyId} states={views} /> : null}
      </div>
    );
  }
  // A sheet frame judges one moment of the preview, so it draws nothing else.
  if (focus === storyId) return <StoryStage className="" id={storyId} states={views} title={title}>{children}</StoryStage>;

  const side = layout === "side";
  const controls = (
    <div className="flex min-w-0 flex-col gap-3 p-4">
      <StoryPager current={storyId}>
        <header>
          <h2
            className="cursor-grab select-none text-lg font-semibold text-text active:cursor-grabbing"
            {...visReferenceDragProps({ kind: "story", id: storyId, label: title })}
          >
            {title}
          </h2>
          {description ? <p className="mt-0.5 text-sm text-fg/muted">{description}</p> : null}
        </header>
      </StoryPager>
      {questions ? <StoryQuestions id={storyId} kind="questions" layout={layout === "row" ? "row" : "stack"} questions={questions} /> : null}
      {tuning ? <StoryQuestions id={storyId} kind="tuning" layout="row" questions={tuning} /> : null}
      {views.length ? <StoryViewTabs id={storyId} states={views} /> : null}
    </div>
  );
  // Stacked, the preview runs edge to edge under one dashed rule; side by side, one dashed rule splits it from the column.
  const edge = side ? "border-t-2 border-dashed border-fg/15 @2xl/story:border-t-0 @2xl/story:border-r-2" : "border-t-2 border-dashed border-fg/15";
  return (
    <section
      aria-label={title}
      className={side ? "@container/story" : ""}
      data-vis-questions={JSON.stringify(questionOptions(questions))}
      data-vis-states={JSON.stringify(views.map(state => state.name))}
      data-vis-story={storyId}
      data-vis-title={title}
    >
      <div className={side ? "flex flex-col @2xl/story:grid @2xl/story:grid-cols-[1fr_minmax(13rem,17rem)]" : "flex flex-col"}>
        <div className={side ? "min-w-0 @2xl/story:order-last" : "min-w-0"}>{controls}</div>
        <StoryStage className={edge} id={storyId} states={views} title={title}>{children}</StoryStage>
      </div>
    </section>
  );
}
