/*
 * Exports:
 * - holdsStories: whether a node lays out Stories itself, so a wrapper must not frame it as one mockup.
 * - MockupStage: the dashed frame around a story's or an Options preview's product surface, set apart from the vis; agent
 *   checks grade what each option visibly changes inside it.
 * - StoryState: one moment of a story's mockup that only interaction reaches, shown as its own tab beside the demo.
 * - default Story: one user story of a mockup, one per page: a heading (whose title the user drags into notes as a
 *   reference) between previous and next buttons and a story picker, its collapsible design questions and tuning sliders,
 *   then its mockup stage, under Demo · state tabs when it has states. Agent checks see every story at once; a sheet frame
 *   sees only its focused one. Each story's section carries what agent sheets vary: its questions' options and its states.
 */
import { Children, Fragment, isValidElement, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import Disclosure from "../ui/Disclosure";
import PressDragMenu from "../ui/PressDragMenu";
import PrimaryButton from "../ui/PrimaryButton";
import Tabs, { Tab } from "../ui/Tabs";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "../workbench/workbench-icons";
import { QuestionGroup, questionIds, questionOptions, useLockedCount } from "./Question";
import { isAgentCheck, useVisState, visFocus, visReferenceDragProps } from "./vis-bridge";
import { useVisGradeStage } from "./vis-grade";
import { VIS_STORY_CONTROL_ID, visStoryViewId } from "workbench-shared/workbench/vis/vis-contract";
import { currentVisStory, registerVisStory, stepVisStory, useVisStories } from "./vis-stories";

/** Whether a node lays out Stories itself (through fragments), so it brings its own stages. */
export function holdsStories(node: ReactNode): boolean {
  return Children.toArray(node).some(child => isValidElement<{ children?: ReactNode }>(child)
    && (child.type === Story || (child.type === Fragment && holdsStories(child.props.children))));
}

/** `name` is what an agent's grade calls this stage. */
export function MockupStage({ children, name }: { children: ReactNode; name: string }) {
  return <div className="min-w-0 rounded-2xl border-2 border-dashed border-fg/15 p-4" ref={useVisGradeStage(name)}>{children}</div>;
}

/**
 * A moment such as an open menu, a hover card or a drag in progress. `render` replaces the demo mockup for it; `act`
 * instead runs on a fresh demo mockup's stage once it mounts, putting it into that moment.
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

/** Previous and next, then a list of every story; drawn only once the vis has more than one story to move between. */
function StoryPager({ current, children }: { current: string; children: ReactNode }) {
  const stories = useVisStories();
  const [, setStory] = useVisState<string | null>(VIS_STORY_CONTROL_ID, null);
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

/**
 * A fresh demo mockup put into a state's moment: `act` runs on its stage once, after the mockup has painted and the
 * frame has grown to it, since menus close when their window resizes. Vis files pass inline acts, so following each new
 * one would act again on every render, undoing a toggle such as an open menu.
 */
function ActedStage({ act, children }: { act: (stage: HTMLElement) => void; children: ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  const latest = useRef(act);
  latest.current = act;
  useEffect(() => {
    let live = true;
    const run = () => { if (live && stage.current) latest.current(stage.current); };
    const frame = requestAnimationFrame(() => { if (window.wb) window.wb.whenSized(run); else run(); });
    return () => { live = false; cancelAnimationFrame(frame); };
  }, []);
  return <div className="contents" ref={stage}>{children}</div>;
}

/** The demo, or the state the synced tab names; a stored name no state has any more shows the demo. */
function StoryViews({ children, id, states }: { children: ReactNode; id: string; states: readonly StoryState[] }) {
  const [view, setView] = useVisState<string | null>(visStoryViewId(id), null);
  const state = states.find(candidate => candidate.name === view) ?? null;
  return (
    <>
      <Tabs className="flex flex-wrap gap-1" label="Story views">
        <Tab as="button" onClick={() => setView(null)} selected={!state} variant="inline">Demo</Tab>
        {states.map(candidate => (
          <Tab as="button" key={candidate.name} onClick={() => setView(candidate.name)} selected={state === candidate} variant="inline">{candidate.name}</Tab>
        ))}
      </Tabs>
      {!state ? children
        : state.render !== undefined ? state.render
        : state.act ? <ActedStage act={state.act} key={state.name}>{children}</ActedStage>
        : children}
    </>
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
  const [stored] = useVisState<string | null>(VIS_STORY_CONTROL_ID, null);
  const focus = visFocus();
  const current = focus ?? currentVisStory(stories, stored);
  // An agent's whole-page check stacks every story, so its grade and its sheet layout see all of them.
  if (current !== storyId && !(isAgentCheck() && focus === null)) return null;

  const panel = questions || tuning ? (
    <div className="flex min-w-0 flex-col gap-2">
      {questions ? <StoryQuestions id={storyId} kind="questions" layout={layout === "row" ? "row" : "stack"} questions={questions} /> : null}
      {tuning ? <StoryQuestions id={storyId} kind="tuning" layout="row" questions={tuning} /> : null}
    </div>
  ) : null;
  const mockup = <MockupStage name={title}>{children}</MockupStage>;
  const stage = states?.length
    ? <div className="flex min-w-0 flex-col gap-2"><StoryViews id={storyId} states={states}>{mockup}</StoryViews></div>
    : mockup;
  return (
    <section
      aria-label={title}
      className="flex flex-col gap-3 p-4"
      data-vis-questions={JSON.stringify(questionOptions(questions))}
      data-vis-states={JSON.stringify(states?.map(state => state.name) ?? [])}
      data-vis-story={storyId}
      data-vis-title={title}
    >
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
      {layout === "side" && panel ? (
        <div className="@container/story">
          <div className="flex flex-col gap-4 @2xl/story:grid @2xl/story:grid-cols-[1fr_minmax(13rem,17rem)] @2xl/story:items-start">
            <div className="min-w-0 @2xl/story:order-last">{panel}</div>
            {stage}
          </div>
        </div>
      ) : (
        <>
          {panel}
          {stage}
        </>
      )}
    </section>
  );
}
