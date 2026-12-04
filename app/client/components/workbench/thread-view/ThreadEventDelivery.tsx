/*
 * Exports:
 * - default ThreadEventDelivery: one delivered event message as bubbles, one per event (a skill-drawn batch stays whole): which
 *   subscription and when, the subscriber's notes, then its events drawn by an active skill's event matcher, else as Workbench's own events
 *   read, else as their payload clamped until tapped; then what the filter said and any delivery notes.
 */
"use client";

import { useContext, type ReactNode } from "react";
import type { WorkbenchEventBatch, WorkbenchEventDelivery, WorkbenchEventOccurrence } from "workbench-shared/workbench/thread/thread-event-delivery";
import type { SkillMcpEventMatch } from "workbench-shared/workbench/skills/SkillMcpMatcherRuntime";
import { getSkillMcpDisplayParts, matchSkillMcpEvents, readSkillMcpEventBatch } from "../../../workbench/thread/command-matchers/skill-mcp";
import Chip from "../../ui/Chip";
import ClampedText from "../../ui/ClampedText";
import RecessedCode from "../../ui/RecessedCode";
import { tooltip } from "../../ui/tooltip-attributes";
import { useProject } from "../use-projects";
import { ClockIcon } from "../workbench-icons";
import { SubscriptionHeading, SubscriptionNotes } from "./McpSubscriptionCard";
import ThreadComponentTree from "./ThreadComponentTree";
import { ThreadSkillComponentPreviewContext } from "./ThreadSkillCallComponent";
import { useThreadSkillComponent } from "./ThreadSkillExtensions";
import ThreadSteerDecoration, { type ThreadSteerState } from "./ThreadSteerDecoration";
import { ThreadSkillItemContext } from "./ThreadSkillInlineParts";
import { getSkillMcpIcon } from "./thread-activity-chips";
import { ThreadCommandStageParts } from "./thread-view-primitives";
import { eventTimeLabel, workbenchEventDisplay } from "./workbench-event-displays";

type ComponentMatch = SkillMcpEventMatch & { presentation: { component: string } };

function LiveSkillEvents({ batch, fallback, match }: { batch: WorkbenchEventBatch; fallback: ReactNode; match: ComponentMatch }) {
  const { component, props } = match.presentation;
  const key = JSON.stringify(["events", match.skillPath, component, batch.id, batch.events.map(event => event.id), props ?? null]);
  const state = useThreadSkillComponent(key, {
    kind: "inline", skillPath: match.skillPath, component, props: { ...props, batch: readSkillMcpEventBatch(batch) },
  });
  if (state.status === "failed") {
    return <>
      <p className="m-0 text-[0.78em] leading-[1.6] text-fg/muted" {...tooltip(state.error.length > 300 ? state.error : null)}>
        {component} could not render: {state.error.slice(0, 300)}
      </p>
      {fallback}
    </>;
  }
  if (state.status === "pending") return null;
  return <ThreadComponentTree fallback={fallback} key={key} tree={state.tree} />;
}

/** A skill's own drawing of a batch, given `{ ...props, batch }`; the events as Workbench draws them show when it cannot render. */
function SkillEvents(props: { batch: WorkbenchEventBatch; fallback: ReactNode; match: ComponentMatch }) {
  const preview = useContext(ThreadSkillComponentPreviewContext);
  if (!preview) return <LiveSkillEvents {...props} />;
  const { batch, fallback, match } = props;
  return preview({ component: match.presentation.component, fallback, props: { ...match.presentation.props, batch: readSkillMcpEventBatch(batch) } });
}

const PAYLOAD_CLASS = "min-w-0 whitespace-pre-wrap font-mono text-[0.8rem] leading-[1.55] text-text [overflow-wrap:anywhere]";

/** One event as Workbench reads it: its own events by what they mean, any other by its payload, clamped until tapped. */
function EventPayload({ batch, event, timed }: { batch: WorkbenchEventBatch; event: WorkbenchEventOccurrence; timed: boolean }) {
  const drawn = workbenchEventDisplay(batch)?.received(event.data, null);
  // Shut, a payload reads furthest on one line; open, it reads best indented.
  const shut = JSON.stringify(event.data);
  return <div className="flex min-w-0 flex-col gap-1">
    {timed ? <span className="text-[0.78rem] text-fg/muted">{eventTimeLabel(event.at)}</span> : null}
    {drawn !== undefined ? drawn : (
      // The padding sits outside the clamp, which would otherwise show a sliver of the next line in it.
      <div className="min-w-0 rounded-[0.6rem] bg-fg/4 px-2.5 py-2">
        <ClampedText className={PAYLOAD_CLASS} contentKey={shut} lines={2}>
          {open => open ? JSON.stringify(event.data, null, 2) : shut}
        </ClampedText>
      </div>
    )}
  </div>;
}

function hasComponent(match: SkillMcpEventMatch | null): match is ComponentMatch {
  return Boolean(match?.presentation.component);
}

/** One bubble: some or all of a batch's events under what names their subscription. */
function EventBubble({ batch, events, match, count, lead, steerState }: {
  steerState: ThreadSteerState;
  batch: WorkbenchEventBatch;
  events: readonly WorkbenchEventOccurrence[];
  match: SkillMcpEventMatch | null;
  /** How many events this bubble stands for, counting earlier ones its newest stands in front of. */
  count: number;
  /** The batch's first bubble, which carries what belongs to the whole batch: its notes and its filter's verdict. */
  lead: boolean;
}) {
  const SkillIcon = match?.presentation.icon ? getSkillMcpIcon(match.presentation.icon) : null;
  const time = eventTimeLabel(events.at(-1)!.at);
  const whole = events.length === batch.events.length;
  const adds = events.some(event => workbenchEventDisplay(batch)?.received(event.data, null) !== null) || events.length > 1;
  const payloads = adds ? <div className="flex min-w-0 flex-col gap-2">
    {events.map(event => <EventPayload batch={batch} event={event} key={event.id} timed={events.length > 1} />)}
  </div> : null;
  const summary = match?.presentation.summary.length ? <span className="inline-flex min-w-0 items-baseline gap-[0.3rem] text-fg/muted">
    <ThreadSkillItemContext value={batch.id}>
      <ThreadCommandStageParts parts={getSkillMcpDisplayParts(match.presentation.summary, match.skillPath)} />
    </ThreadSkillItemContext>
  </span> : null;
  const counted = count > 1 ? <span {...tooltip(batch.coalesced
    ? `${batch.coalesced.count} earlier since ${eventTimeLabel(batch.coalesced.since)} stand behind the newest`
    : null)}>{count} events</span> : null;
  return <article className="w-fit max-w-full min-w-0" data-thread-event-batch={batch.id}><ThreadSteerDecoration className="flex min-w-0 flex-col gap-2 text-left" state={steerState}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <SubscriptionHeading icon={SkillIcon ? <SkillIcon className="shrink-0 text-fg/72" size={14} /> : undefined} subscription={batch} />
        {summary}
      </span>
      <span className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
        {counted ? <Chip plain>{counted}</Chip> : null}
        <Chip icon={ClockIcon} plain>{time}</Chip>
      </span>
    </div>
    {lead && batch.deliveryDetails ? <SubscriptionNotes text={batch.deliveryDetails} /> : null}
    {whole && hasComponent(match) ? <SkillEvents batch={batch} fallback={payloads} match={match} /> : payloads}
    {lead && batch.verdict ? <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[0.78rem] text-fg/muted">Its filter said</span>
      <RecessedCode className="block max-h-40 overflow-y-auto">{batch.verdict}</RecessedCode>
    </div> : null}
  </ThreadSteerDecoration></article>;
}

/** A batch as its bubbles: one per event, unless a skill draws the batch whole. */
function EventBatch({ batch, steerState }: { batch: WorkbenchEventBatch; steerState: ThreadSteerState }) {
  const matchers = useProject.contextual()?.matcherContext.skillMcpMatchers ?? null;
  const match = matchers ? matchSkillMcpEvents(matchers, batch) : null;
  const earlier = batch.coalesced?.count ?? 0;
  if (hasComponent(match) || batch.events.length < 2) {
    return <EventBubble batch={batch} count={batch.events.length + earlier} events={batch.events} lead match={match} steerState={steerState} />;
  }
  return <>
    {batch.events.map((event, index) => <EventBubble
      batch={batch}
      count={index === batch.events.length - 1 ? 1 + earlier : 1}
      events={[event]}
      key={event.id}
      lead={index === 0}
      match={match}
      steerState={steerState}
    />)}
  </>;
}

export default function ThreadEventDelivery({ delivery, steerState = null }: {
  delivery: WorkbenchEventDelivery;
  /** Each bubble's delivery decoration while the message is held or undelivered. */
  steerState?: ThreadSteerState;
}) {
  return <div className="flex min-w-0 flex-col items-end gap-2 text-left">
    {delivery.batches.map((batch, index) => <EventBatch batch={batch} key={`${batch.id}:${index}`} steerState={steerState} />)}
    {delivery.notes.map((note, index) => <p className="m-0 whitespace-pre-wrap px-1 text-sm text-fg/muted [overflow-wrap:anywhere]" key={index}>{note}</p>)}
  </div>;
}
