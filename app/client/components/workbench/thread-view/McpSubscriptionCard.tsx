/*
 * Exports:
 * - McpSubscription: one MCP event subscription as its card draws it, however it was learnt: asked about, recorded or held;
 *   `McpSubscription.ofThread` reads one a thread holds.
 * - SubscriptionHeading: a subscription's event (icon, name and, from other servers, the server) before its bold title.
 * - SubscriptionNotes: a subscription's delivery details as a quote clamped until tapped.
 * - presentSubscriptionSections: the card sections a subscription has something to draw in.
 * - default McpSubscriptionCard: the subscription as one recessed card (or, `flush`, a bare row with plain facts): heading and
 *   limits (including whether it holds events while paused), then what it wakes on, its filter and notes; inside a record or behind a disclosure, all but its head show only once open. Workbench's own events show their icon, a
 *   plain summary and what their arguments mean.
 */
"use client";

import type { ComponentType, ReactNode } from "react";
import type { CommandAction } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import { getThreadCommandDisplay } from "../../../workbench/thread/thread-command-matchers";
import Chip from "../../ui/Chip";
import ClampedText from "../../ui/ClampedText";
import RecessedCode from "../../ui/RecessedCode";
import { useProject } from "../use-projects";
import { ClockIcon, HourglassIcon, RefreshCwIcon, ZapIcon, type IconProps } from "../workbench-icons";
import { ThreadInlineList } from "./ThreadAgentNameList";
import ThreadCommandDisplay from "./ThreadCommandDisplay";
import ThreadRequester, { type ThreadPermissionAgents } from "./ThreadRequester";
import { eventTimeLabel, workbenchEventDisplay } from "./workbench-event-displays";

export type McpSubscription = Omit<Extract<WorkbenchPermissionSubject, { kind: "mcpSubscription" }>, "kind" | "requester">;

export namespace McpSubscription {
  /** A subscription a thread holds, as its card draws it. */
  export function ofThread(subscription: WorkbenchThreadEventSubscription): McpSubscription {
    return {
      server: subscription.server, event: subscription.event, arguments: subscription.arguments, maxPerHour: subscription.maxPerHour,
      description: subscription.description ?? "",
      ...subscription.keepAwake ? { keepAwake: true as const } : {},
      ...subscription.holdWhilePaused ? { holdWhilePaused: true as const } : {},
      ...subscription.filter ? { filter: subscription.filter } : {},
      ...subscription.deliveryDetails ? { deliveryDetails: subscription.deliveryDetails } : {},
      ...subscription.title ? { title: subscription.title } : {},
      ...subscription.presentation ? { presentation: subscription.presentation } : {},
    };
  }
}

const NO_COMMAND_ACTIONS: CommandAction[] = [];

function SubscriptionAgents({ threadIds, agents }: { threadIds: readonly string[]; agents: ThreadPermissionAgents | null }) {
  return <ThreadInlineList items={threadIds.map(threadId => ({ key: threadId, label: <ThreadRequester agents={agents} threadId={threadId} /> }))} />;
}

/** A subscription's command, drawn as approvals draw theirs. */
function SubscriptionCommand({ command }: { command: string }) {
  const project = useProject.contextual();
  const input = { command, commandActions: NO_COMMAND_ACTIONS, cwd: "" };
  const display = project?.commandDisplay(input) ?? getThreadCommandDisplay(input);
  return <ThreadCommandDisplay command={command} display={display} previewHeight="auto" />;
}

/** The command as a step row, then the threads it watches. */
function PresentationRows({ presentation, agents }: {
  presentation: NonNullable<McpSubscription["presentation"]>;
  agents: ThreadPermissionAgents | null;
}) {
  return <>
    {presentation.command ? <SubscriptionCommand command={presentation.command} /> : null}
    {presentation.threads?.length ? <p className="m-0 flex min-w-0 items-baseline gap-1 text-sm text-fg/muted">
      <span className="shrink-0">Watches</span><SubscriptionAgents agents={agents} threadIds={presentation.threads} />
    </p> : null}
  </>;
}

/** What the agent wants told with each batch (its delivery details): a quote clamped to two lines until its text is tapped. */
export function SubscriptionNotes({ text }: { text: string }) {
  return <ClampedText className="whitespace-pre-wrap border-l-2 border-fg/15 pl-2.5 text-sm leading-[1.6] text-text [overflow-wrap:anywhere]"
    contentKey={text} lines={2}>{text}</ClampedText>;
}

/**
 * A subscription's heading: its event (icon, name and, from other servers, the server) small and muted before its bold title, in one
 * trimmed run so both share a baseline and centre on the icon; untitled, the event stands as the heading.
 */
export function SubscriptionHeading({ subscription, icon }: {
  subscription: { server: string; event: string; title?: string | null | undefined };
  /** Replaces the event's own icon, as a skill presenting its events may. */
  icon?: ReactNode;
}) {
  const workbench = workbenchEventDisplay(subscription);
  const Icon = workbench?.Icon ?? ZapIcon;
  if (!subscription.title) {
    return <span className="inline-flex min-w-0 items-center gap-1.5 text-base font-semibold leading-snug text-text">
      {icon ?? <Icon className="shrink-0 text-fg/72" size={16} />}
      <span className="min-w-0 break-all text-trim">
        {subscription.event}{workbench ? null : <> <code className="text-[0.8rem] font-normal text-fg/muted">{subscription.server}</code></>}
      </span>
    </span>;
  }
  return <span className="inline-flex min-w-0 items-center gap-1.5">
    {icon ?? <Icon className="shrink-0 text-fg/72" size={14} />}
    <span className="min-w-0 text-trim">
      <span className="break-all text-[0.8rem] text-fg/muted">
        {subscription.event}{workbench ? null : <> <code>{subscription.server}</code></>}
      </span>
      <span aria-hidden className="text-fg/40"> · </span>
      <span className="break-words text-base font-semibold leading-snug text-text">{subscription.title}</span>
    </span>
  </span>;
}

/** The parts of a subscription card: all but the head can wait for the card to open. */
type CardSection = "head" | "description" | "trigger" | "filter" | "notes";

/** The sections this subscription has something to draw in. */
export function presentSubscriptionSections(subscription: McpSubscription): ReadonlySet<CardSection> {
  const { presentation } = subscription;
  const present: CardSection[] = ["head"];
  if (workbenchEventDisplay(subscription)?.summary ?? subscription.description) present.push("description");
  if (presentation ? presentation.command || presentation.threads?.length : subscription.arguments !== "{}") present.push("trigger");
  if (subscription.filter) present.push("filter");
  if (subscription.deliveryDetails) present.push("notes");
  return new Set(present);
}

/**
 * Inside a record, all but the head (and any failed attempts folded in first) show only once the record opens, so opening only
 * adds sections and never redraws the ones already shown. With a `disclosure`, the heading itself opens and shuts the rest.
 */
export default function McpSubscriptionCard({
  subscription, agents, rounded = true, inRecord = false, failures = null, disclosure = null, action = null, flush = false,
}: {
  /** A row among rows: no background, padding or pills of its own. */
  flush?: boolean;
  subscription: McpSubscription;
  agents: ThreadPermissionAgents | null;
  rounded?: boolean;
  inRecord?: boolean;
  /** Failed attempts folded into a record, drawn first while the record shows them. */
  failures?: ReactNode;
  /** Makes the heading a toggle for everything under it. */
  disclosure?: { open: boolean; onToggle: () => void } | null;
  /** A control at the end of the head, such as removing the subscription. */
  action?: ReactNode;
}) {
  const presentation = subscription.presentation;
  const workbench = workbenchEventDisplay(subscription);
  const description = workbench?.summary ?? subscription.description;
  const present = presentSubscriptionSections(subscription);
  const openOnly = inRecord ? "" : undefined;
  const shut = disclosure !== null && !disclosure.open;
  const heading = <SubscriptionHeading subscription={subscription} />;
  const facts: { icon?: ComponentType<IconProps>; text: string }[] = [
    ...presentation?.every ? [{ icon: RefreshCwIcon, text: `every ${presentation.every}` }] : [],
    ...presentation?.timeout ? [{ icon: HourglassIcon, text: `up to ${presentation.timeout} per run` }] : [],
    ...presentation?.at ? [{ icon: ClockIcon, text: eventTimeLabel(presentation.at) }] : [],
    ...subscription.keepAwake ? [{ text: "keeps the daemon awake" }] : [],
    ...subscription.holdWhilePaused ? [{ text: "holds events while paused" }] : [],
    ...workbench ? [] : [{ icon: ZapIcon, text: `up to ${subscription.maxPerHour}/hour` }],
  ];
  return <div
    className={`
      flex flex-col gap-2
      ${flush ? "" : "bg-recess px-3.5 py-3"}
      ${rounded && !flush ? "rounded-[0.9rem]" : ""}
    `}
  >
    {failures ? <div className="min-w-0" data-record-detail={openOnly}>{failures}</div> : null}
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      {disclosure && present.size > 1
        ? <button aria-expanded={disclosure.open} className="min-w-0 cursor-pointer text-left" onClick={disclosure.onToggle} type="button">{heading}</button>
        : heading}
      <span className={`flex shrink-0 flex-wrap items-center ${flush ? "gap-x-3 gap-y-1" : "gap-1"}`}>
        {facts.map(fact => <Chip icon={fact.icon} key={fact.text} plain={flush}>{fact.text}</Chip>)}
        {action}
      </span>
    </div>
    {shut ? null : <>
      {description ? <p className="m-0 text-sm text-fg/muted" data-record-detail={openOnly}>{description}</p> : null}
      {present.has("trigger") ? <div className="flex min-w-0 flex-col gap-2" data-record-detail={openOnly}>
        {presentation ? <PresentationRows agents={agents} presentation={presentation} />
          : <RecessedCode>{subscription.arguments}</RecessedCode>}
      </div> : null}
      {subscription.filter ? <div className="flex min-w-0 flex-col gap-1" data-record-detail={openOnly}>
        <span className="text-[0.78rem] text-fg/muted">Runs as this thread on each batch; exit 0 sleeps through it</span>
        <RecessedCode>{subscription.filter}</RecessedCode>
      </div> : null}
      {subscription.deliveryDetails ? <div className="min-w-0" data-record-detail={openOnly}>
        <SubscriptionNotes text={subscription.deliveryDetails} />
      </div> : null}
    </>}
  </div>;
}
