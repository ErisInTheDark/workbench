/*
 * Exports:
 * - McpToolCard: recessed card naming one MCP server tool, with its markdown description clamped to three lines until expanded.
 * - ThreadPermissionRequestSubject: a pending permission subject, with network targets marked by whether this app reaches their daemon.
 * - ThreadPermissionRequestPanel: the composer's pending permission request; Approve, Always (event subscriptions only) and Deny
 *   (Shift: Stop) render into the composer's action slot. Network requests show the target as the app draws it and what each side gets
 *   instead of the agent's reason; approval stays disabled when this app cannot reach the target's daemon. Register requests warn that
 *   the command runs unsandboxed. A forwarded request names its subagent beside the title; event subscriptions carry a help button
 *   opening MCP server settings, and Workbench's own events show their icon, a plain summary and what their arguments mean;
 *   subscriptions read by their title after their event, with their notes as a quote clamped until tapped.
 * - ThreadPermissionDecisionCard: the transcript's record of an answered permission request; a subscription's record shows its
 *   heading closed and opens on tap to the rest.
 * - ThreadMcpDownloadCard: the transcript's record of an `mcp_download`: status and server, then the file name and source URL.
 * - ThreadMcpEditSubscriptionCard: a completed or running `mcp_edit_subscription`, drawn as the subscribe record is, with the
 *   subscription's new notes; failed attempts folded before it open on request.
 */
"use client";

import {
  useContext, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentType, type KeyboardEvent, type MouseEvent, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { NetworkTarget } from "workbench-shared/workbench/network/network-access";
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { WORKBENCH_MCP_SERVER_NAME } from "workbench-shared/workbench/mcp/mcp-server-settings";
import IconButton from "../../ui/IconButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { mcpToolLabel } from "../../../workbench/mcp-tool-label";
import type { CommandAction } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getThreadCommandDisplay } from "../../../workbench/thread/thread-command-matchers";
import { useProject } from "../use-projects";
import { ThreadInlineList } from "./ThreadAgentNameList";
import ThreadRequester, { type ThreadPermissionAgents } from "./ThreadRequester";
import ThreadCommandDisplay from "./ThreadCommandDisplay";
import { openCenteredMcpSignInPopup } from "../../../workbench/mcp-sign-in-popup";
import MarkdownRender from "../../ui/MarkdownRender";
import PrimaryButton from "../../ui/PrimaryButton";
import {
  AlarmClockIcon, BookBookmarkIcon, BotIcon, CheckCheckIcon, CheckIcon, CircleQuestionMarkIcon, ClockIcon, DownloadIcon,
  GitArcWaitIcon, GitCommitIcon, HomeIcon, KeyRoundIcon, LockIcon, MegaphoneIcon, NetworkIcon, ProjectIcon, RefreshCwIcon,
  SendHorizontalIcon, ShieldAlertIcon, SquareIcon, SquarePenIcon, TerminalIcon, XIcon, ZapIcon, type IconProps,
} from "../workbench-icons";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import NetworkTargetDisplay from "./NetworkTargetDisplay";
import ThreadCardHistoryContext from "./ThreadCardHistoryContext";
import ThreadExpandedContext from "./ThreadExpandedContext";
import ThreadStepRow from "./ThreadStepRow";

type Subject<Kind extends WorkbenchPermissionSubject["kind"]> = Extract<WorkbenchPermissionSubject, { kind: Kind }>;

export type ThreadPermissionRequestSubject =
  | Exclude<WorkbenchPermissionSubject, { kind: "network" }>
  /** `reachable` is false when this app cannot reach the target's daemon, so it cannot write the grant there. */
  | (Subject<"network"> & { reachable: boolean });

const PANEL_TITLES = {
  mcpTool: "Enable MCP tool", mcpAuthorization: "Sign in to MCP server", mcpConnection: "Connect MCP server",
  mcpRegistration: "Add MCP server", mcpSubscription: "Subscribe to MCP event", network: "Allow agent network access",
} as const;
const DECISION_LABELS = {
  mcpTool: { approved: "Enabled MCP tool", denied: "Denied MCP tool" },
  mcpAuthorization: { approved: "Signed in to MCP server", denied: "Skipped MCP server sign-in" },
  mcpConnection: { approved: "Connected MCP server", denied: "Denied MCP server" },
  mcpRegistration: { approved: "Added MCP server", denied: "Didn't add MCP server" },
  mcpSubscription: { approved: "Subscribed to MCP event", denied: "Denied MCP event" },
  network: { approved: "Allowed network access", denied: "Denied network access" },
} as const;
const SUBSCRIPTION_HELP = "Each event starts or steers this thread, marked untrusted. Remove subscriptions any time in MCP server settings.";
const UNREACHABLE_NETWORK_TARGET = "You don't have access to the daemon this agent wants to network with. Either gain access or approve this prompt from another device.";

type Capability = { Icon: ComponentType<IconProps>; label: string };
/** What approving lets the asking agent do, and what the target may do back. */
const NETWORK_GRANTS: Record<NetworkTarget["kind"], { agent: Capability[]; target: Capability[] }> = {
  thread: {
    agent: [{ Icon: SendHorizontalIcon, label: "message" }, { Icon: BookBookmarkIcon, label: "recall" }],
    target: [{ Icon: SendHorizontalIcon, label: "message reply" }],
  },
  folder: { agent: [{ Icon: BotIcon, label: "subagent profiles" }, { Icon: BotIcon, label: "create subagents" }], target: [] },
  feedback: { agent: [{ Icon: MegaphoneIcon, label: "feedback" }], target: [] },
};
const NETWORK_HEADINGS: Record<NetworkTarget["kind"], (hostname: string) => string> = {
  thread: hostname => `Allow networking with a thread on ${hostname}?`,
  folder: hostname => `Allow creating subagents in a folder on ${hostname}?`,
  feedback: hostname => `Allow reading feedback on ${hostname}?`,
};

function NetworkGrants({ kind }: { kind: NetworkTarget["kind"] }) {
  const line = (who: string, capabilities: Capability[]) => <div className="flex min-w-0 flex-wrap items-center gap-1.5">
    <span className="text-[0.8rem] text-fg/muted">{who}</span>
    {capabilities.map(({ Icon, label }) => <Chip icon={Icon} key={label}>{label}</Chip>)}
  </div>;
  return <div className="flex flex-col gap-1.5 px-1">
    {line("This agent gets:", NETWORK_GRANTS[kind].agent)}
    {NETWORK_GRANTS[kind].target.length ? line("Target agent gets:", NETWORK_GRANTS[kind].target) : null}
  </div>;
}

/** The remote thread, folder or feedback an agent asks to reach, drawn as the app draws it elsewhere. */
function NetworkTargetCard({ target, rounded = true, compact = false }: { target: NetworkTarget; rounded?: boolean; compact?: boolean }) {
  return <div className={`bg-recess p-1 ${rounded ? "rounded-[0.9rem]" : ""}`}><NetworkTargetDisplay compact={compact} target={target} /></div>;
}

/** The server an agent asks to connect for its turn, by name and the URL it serves at. */
function McpConnectionCard({ connection, rounded = true }: { connection: Subject<"mcpConnection">; rounded?: boolean }) {
  return <div className={`flex min-w-0 flex-wrap items-baseline gap-x-2 bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    <span className="text-base font-semibold text-text">{connection.server}</span>
    <code className="break-all text-[0.8rem] text-fg/muted">{connection.url}</code>
  </div>;
}

const REGISTRATION_SCOPES = {
  project: { Icon: ProjectIcon, label: "This project", detail: "Runs from this project's folder" },
  global: { Icon: HomeIcon, label: "All projects", detail: "Runs from your home folder, in every project" },
} as const;

/** The cli server an agent asks to add for good: its name, which projects get it, and the exact command line it runs. */
function McpRegistrationCard({ registration, rounded = true }: { registration: Subject<"mcpRegistration">; rounded?: boolean }) {
  const scope = REGISTRATION_SCOPES[registration.scope];
  return <div className={`flex flex-col gap-2 bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span className="min-w-0 break-all text-base font-semibold text-text">{registration.server}</span>
      <Chip className="shrink-0" icon={scope.Icon} {...tooltip(scope.detail)}>{scope.label}</Chip>
    </div>
    <div className="flex min-w-0 items-start gap-2 rounded-[0.6rem] bg-fg/4 px-2.5 py-2 font-mono text-[0.8rem] leading-[1.55] text-text">
      <TerminalIcon className="mt-[0.2em] shrink-0 text-fg/60" size={14} />
      <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{registration.commandLine}</code>
    </div>
  </div>;
}

const NO_COMMAND_ACTIONS: CommandAction[] = [];

/**
 * Workbench's own events, which present their arguments and need no server name or delivery limit; `summary` replaces the agent-facing
 * event description for the person deciding.
 */
const WORKBENCH_EVENTS: Record<string, { Icon: ComponentType<IconProps>; summary: string }> = {
  timer: { Icon: AlarmClockIcon, summary: "Wake at the time shown, or on the schedule shown." },
  script: { Icon: TerminalIcon, summary: "Wake when this sandboxed command exits other than code 0." },
  "threads.done": { Icon: GitArcWaitIcon, summary: "Wake once the threads below stop working." },
  "feedback.accumulated": { Icon: MegaphoneIcon, summary: "Wake when unaddressed feedback piles up." },
  proposals: { Icon: GitCommitIcon, summary: "Wake when proposals are made or accepted." },
};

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

/** A small pill: optional icon, then trimmed text, so icon and letters centre on each other; a fixed height keeps icon-less pills level. */
function Chip({ icon: Icon, children, className = "", ...props }: ComponentProps<"span"> & { icon?: ComponentType<IconProps> }) {
  return <span className={`inline-flex h-5 items-center gap-1 rounded-full bg-fg/6 px-2 text-[0.78rem] text-text ${className}`} {...props}>
    {Icon ? <Icon className="shrink-0 text-fg/72" size={12} /> : null}<span className="text-trim">{children}</span>
  </span>;
}

function timeLabel(at: string) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The command as a step row, then the threads it watches. */
function PresentationRows({ presentation, agents }: {
  presentation: NonNullable<Subject<"mcpSubscription">["presentation"]>;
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
function Notes({ text }: { text: string }) {
  return <ClampedText className="whitespace-pre-wrap border-l-2 border-fg/15 pl-2.5 text-sm leading-[1.6] text-text [overflow-wrap:anywhere]"
    contentKey={text} lines={2}>{text}</ClampedText>;
}

/**
 * A subscription's heading: its event (icon, name and, from other servers, the server) small and muted before its bold title, in one
 * trimmed run so both share a baseline and centre on the icon; untitled, the event stands as the heading.
 */
function SubscriptionHeading({ subscription }: { subscription: Subject<"mcpSubscription"> }) {
  const workbench = workbenchEvent(subscription);
  const Icon = workbench?.Icon ?? ZapIcon;
  if (!subscription.title) {
    return <span className="inline-flex min-w-0 items-center gap-1.5 text-base font-semibold leading-snug text-text">
      <Icon className="shrink-0 text-fg/72" size={16} />
      <span className="min-w-0 break-all text-trim">
        {subscription.event}{workbench ? null : <> <code className="text-[0.8rem] font-normal text-fg/muted">{subscription.server}</code></>}
      </span>
    </span>;
  }
  return <span className="inline-flex min-w-0 items-center gap-1.5">
    <Icon className="shrink-0 text-fg/72" size={14} />
    <span className="min-w-0 text-trim">
      <span className="break-all text-[0.8rem] text-fg/muted">
        {subscription.event}{workbench ? null : <> <code>{subscription.server}</code></>}
      </span>
      <span aria-hidden className="text-fg/40"> · </span>
      <span className="break-words text-base font-semibold leading-snug text-text">{subscription.title}</span>
    </span>
  </span>;
}

/** The parts of a subscription card: inside a record, all but the head show only once it opens. */
type CardSection = "head" | "description" | "trigger" | "filter" | "notes";

function workbenchEvent(subscription: Subject<"mcpSubscription">) {
  return subscription.server === WORKBENCH_MCP_SERVER_NAME ? WORKBENCH_EVENTS[subscription.event] ?? null : null;
}

/** The sections this subscription has something to draw in. */
function presentSections(subscription: Subject<"mcpSubscription">): ReadonlySet<CardSection> {
  const { presentation } = subscription;
  const present: CardSection[] = ["head"];
  if (workbenchEvent(subscription)?.summary ?? subscription.description) present.push("description");
  if (presentation ? presentation.command || presentation.threads?.length : subscription.arguments !== "{}") present.push("trigger");
  if (subscription.filter) present.push("filter");
  if (subscription.deliveryDetails) present.push("notes");
  return new Set(present);
}

const CODE_BLOCK_CLASS = `
  min-w-0 whitespace-pre-wrap rounded-[0.6rem] bg-fg/4 px-2.5 py-2 font-mono text-[0.8rem] leading-[1.55] text-text
  [overflow-wrap:anywhere]
`;

/**
 * The subscription as one recessed card; inside a record, all but its head (and any failed attempts folded in first) show only once
 * it opens, so opening only adds sections and never redraws the ones already shown.
 */
function McpSubscriptionCard({ subscription, agents, rounded = true, inRecord = false, failures = null }: {
  subscription: Subject<"mcpSubscription">;
  agents: ThreadPermissionAgents | null;
  rounded?: boolean;
  inRecord?: boolean;
  /** Failed attempts folded into a record, drawn first while the record shows them. */
  failures?: ReactNode;
}) {
  const presentation = subscription.presentation;
  const workbench = workbenchEvent(subscription);
  const description = workbench?.summary ?? subscription.description;
  const present = presentSections(subscription);
  const openOnly = inRecord ? "" : undefined;
  return <div className={`flex flex-col gap-2 bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    {failures ? <div className="min-w-0" data-record-detail={openOnly}>{failures}</div> : null}
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <SubscriptionHeading subscription={subscription} />
      <span className="flex shrink-0 flex-wrap items-center gap-1">
        {presentation?.every ? <Chip icon={RefreshCwIcon}>every {presentation.every}</Chip> : null}
        {presentation?.at ? <Chip icon={ClockIcon}>{timeLabel(presentation.at)}</Chip> : null}
        {subscription.keepAwake ? <Chip>keeps the daemon awake</Chip> : null}
        {workbench ? null : <Chip icon={ZapIcon}>up to {subscription.maxPerHour}/hour</Chip>}
      </span>
    </div>
    {description ? <p className="m-0 text-sm text-fg/muted" data-record-detail={openOnly}>{description}</p> : null}
    {present.has("trigger") ? <div className="flex min-w-0 flex-col gap-2" data-record-detail={openOnly}>
      {presentation ? <PresentationRows agents={agents} presentation={presentation} />
        : <code className={CODE_BLOCK_CLASS}>{subscription.arguments}</code>}
    </div> : null}
    {subscription.filter ? <div className="flex min-w-0 flex-col gap-1" data-record-detail={openOnly}>
      <span className="text-[0.78rem] text-fg/muted">Runs as this thread on each batch; exit 0 sleeps through it</span>
      <code className={CODE_BLOCK_CLASS}>{subscription.filter}</code>
    </div> : null}
    {subscription.deliveryDetails ? <div className="min-w-0" data-record-detail={openOnly}>
      <Notes text={subscription.deliveryDetails} />
    </div> : null}
  </div>;
}

function SubjectCard({ subject, agents, rounded, onOpen }: {
  subject: ThreadPermissionRequestSubject;
  agents: ThreadPermissionAgents | null;
  rounded?: boolean;
  onOpen?: (() => void) | undefined;
}) {
  switch (subject.kind) {
    case "mcpTool": return <McpToolCard tool={subject} rounded={rounded} />;
    case "mcpConnection": return <McpConnectionCard connection={subject} rounded={rounded} />;
    case "mcpRegistration": return <McpRegistrationCard registration={subject} rounded={rounded} />;
    case "mcpSubscription": return <McpSubscriptionCard agents={agents} subscription={subject} rounded={rounded} />;
    case "network": return <NetworkTargetCard compact={rounded === false} target={subject.target} rounded={rounded} />;
    case "mcpAuthorization": return <McpAuthorizationCard authorization={subject} rounded={rounded} onOpen={onOpen} />;
  }
}

const LINE_CLAMPS = { 1: "line-clamp-1", 2: "line-clamp-2", 3: "line-clamp-3", 4: "line-clamp-4" } as const;

/** A click that means "toggle": not the end of a text selection, and not on a link inside. */
function isToggleClick(event: MouseEvent<HTMLElement>) {
  return !window.getSelection()?.toString() && !(event.target instanceof Element && event.target.closest("a"));
}

/**
 * Content clamped to `lines`; once something is cut off, the text itself toggles it open and shut, as disclosure lines do.
 * `contentKey` remeasures when content changes.
 */
function ClampedText({ lines, className, contentKey, children }: {
  lines: keyof typeof LINE_CLAMPS;
  className: string;
  contentKey: string;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element || open) return;
    const measure = () => setClamped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, lines, contentKey]);
  const toggles = clamped || open;
  const toggle = () => setOpen(value => !value);
  return <div
    ref={content}
    className={`
      ${className}
      ${open ? "" : LINE_CLAMPS[lines]}
      ${toggles ? "cursor-pointer" : ""}
    `}
    {...toggles ? {
      role: "button",
      tabIndex: 0,
      "aria-expanded": open,
      onClick: (event: MouseEvent<HTMLElement>) => { if (isToggleClick(event)) toggle(); },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggle();
      },
    } : {}}
  >{children}</div>;
}

export function McpToolCard({ tool, rounded = true }: { tool: Subject<"mcpTool">; rounded?: boolean }) {
  return <div className={`bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <span className="text-base font-semibold text-text">{mcpToolLabel({ name: tool.tool, title: tool.title })}</span>
      <code className="break-all text-[0.8rem] text-fg/muted">{tool.server}/{tool.tool}</code>
    </div>
    {tool.description ? <ClampedText className="mt-1 text-sm text-fg/muted [&_p]:my-1 [&_ul]:my-1 [&_ol]:my-1" contentKey={tool.description} lines={3}>
      <MarkdownRender markdown={tool.description} />
    </ClampedText> : null}
  </div>;
}

/** The server and where its link points; pending requests also offer to open the link. */
function McpAuthorizationCard({ authorization, rounded = true, onOpen }: {
  authorization: Subject<"mcpAuthorization">;
  rounded?: boolean;
  onOpen?: () => void;
}) {
  return <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
      <span className="text-base font-semibold text-text">{authorization.server}</span>
      <code className="break-all text-[0.8rem] text-fg/muted">{authorization.host}</code>
    </div>
    {onOpen ? <PrimaryButton type="button" shape="compact" onClick={onOpen}>
      <span className="inline-flex items-center gap-1.5"><KeyRoundIcon size={14} />Open sign-in</span>
    </PrimaryButton> : null}
  </div>;
}

export function ThreadPermissionRequestPanel({
  subject, agents = null, onOpenMcpSettings = null, reason, actionTarget, onDecide, stop,
}: {
  subject: ThreadPermissionRequestSubject;
  agents?: ThreadPermissionAgents | null;
  /** Opens this thread's machine's MCP server settings, where subscriptions are removed; null where settings cannot open. */
  onOpenMcpSettings?: (() => void) | null;
  reason: string;
  /** The composer's action slot, where Send normally sits. */
  actionTarget: HTMLElement | null;
  /** `always` is offered only for event subscriptions. */
  onDecide: (decision: McpToolRequestDecision) => Promise<void>;
  /** The composer's stop action, offered in place of Deny while Shift is held; null when the turn cannot be stopped. */
  stop: { run: () => void; pending: boolean; disabled: boolean; label: string } | null;
}) {
  const [deciding, setDeciding] = useState<McpToolRequestDecision | null>(null);
  const [error, setError] = useState("");
  const shift = useNonTextInputShiftKey({ allowWhileTextInputFocused: true });
  const decide = async (decision: McpToolRequestDecision) => {
    if (deciding) return;
    setDeciding(decision);
    setError("");
    try { await onDecide(decision); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "The answer could not be sent."); }
    finally { setDeciding(null); }
  };
  const openLink = (url: string) => {
    const popup = openCenteredMcpSignInPopup();
    if (!popup) {
      setError("The browser blocked the sign-in window. Allow popups for Workbench and try again.");
      return;
    }
    setError("");
    popup.navigate(url);
  };
  const unreachable = subject.kind === "network" && !subject.reachable;
  const actions: ReactNode = <>
    <PrimaryButton type="button" shape="circle" aria-label="Approve" {...tooltip(unreachable ? UNREACHABLE_NETWORK_TARGET : "Approve")}
      disabled={Boolean(deciding) || unreachable} pendingHalo={deciding === "approve"} onClick={() => { void decide("approve"); }}>
      <CheckIcon size={20} />
    </PrimaryButton>
    {subject.kind === "mcpSubscription" ? <PrimaryButton type="button" shape="circle" aria-label="Always allow this event"
      {...tooltip("Always allow this event")} disabled={Boolean(deciding)} pendingHalo={deciding === "always"} onClick={() => { void decide("always"); }}>
      <CheckCheckIcon size={20} />
    </PrimaryButton> : null}
    {shift && stop
      ? <PrimaryButton type="button" shape="circle" aria-label={stop.label} {...tooltip(stop.label)} disabled={stop.disabled}
        pendingHalo={stop.pending} onClick={stop.run}><SquareIcon size={18} /></PrimaryButton>
      : <PrimaryButton type="button" shape="circle" aria-label="Deny" {...tooltip(stop ? "Deny · Shift to stop" : "Deny")}
        disabled={Boolean(deciding)} pendingHalo={deciding === "deny"} onClick={() => { void decide("deny"); }}>
        <XIcon size={20} />
      </PrimaryButton>}
  </>;
  const url = subject.kind === "mcpAuthorization" ? subject.url : undefined;
  const network = subject.kind === "network" ? subject.target : null;
  return <div className="flex flex-col gap-3 px-1 py-1">
    <div className="flex items-center justify-between gap-2">
      <h3 className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 text-[1.02em] font-semibold leading-[1.35] text-text">
        {network ? <NetworkIcon className="shrink-0 text-fg/72" size={18} /> : null}
        {network ? NETWORK_HEADINGS[network.kind](network.hostname)
          : PANEL_TITLES[subject.kind]}
        {subject.requester && subject.requester !== agents?.threadId ? <span className="font-normal text-fg/muted">
          for <ThreadRequester agents={agents} threadId={subject.requester} />
        </span> : null}
      </h3>
      {subject.kind === "mcpSubscription" ? (
        <IconButton display="hover-border" label="Open MCP server settings" size="compact"
          onClick={onOpenMcpSettings ?? undefined} tooltip={SUBSCRIPTION_HELP} tooltipOptions={{ placement: "top" }}>
          <CircleQuestionMarkIcon size={16} />
        </IconButton>
      ) : null}
    </div>
    <SubjectCard agents={agents} subject={subject} onOpen={url ? () => openLink(url) : undefined} />
    {network ? <NetworkGrants kind={network.kind} /> : reason
      ? <p className="m-0 whitespace-pre-wrap break-words text-[0.95rem] leading-[1.6] text-text">{reason}</p> : null}
    {network?.kind === "thread" && network.daemonProject ? <p className="m-0 flex items-start gap-1.5 px-1 text-sm text-danger">
      <ShieldAlertIcon className="mt-0.5 shrink-0" size={14} />This thread can run commands outside the sandbox on {network.hostname}.
    </p> : null}
    {subject.kind === "mcpRegistration" ? <p className="m-0 flex items-start gap-1.5 px-1 text-sm text-danger">
      <ShieldAlertIcon className="mt-0.5 shrink-0" size={14} />
      <span>Runs outside the sandbox as you whenever agents use it, with every tool enabled. Remove it any time in Settings &gt; Agents &gt; MCP servers.</span>
    </p> : null}
    {unreachable ? <p className="m-0 flex items-start gap-1.5 px-1 text-sm text-amber-700 dark:text-amber-300">
      <LockIcon className="mt-0.5 shrink-0" size={14} />{UNREACHABLE_NETWORK_TARGET}
    </p> : null}
    {error ? <p role="alert" className="m-0 text-[0.84em] text-danger">{error}</p> : null}
    {actionTarget ? createPortal(actions, actionTarget) : <div className="flex items-center justify-end gap-2">{actions}</div>}
  </div>;
}

/** The saved file name from `mcp_download`'s "Saved <name> (<type>, <n> bytes) to <path>" output. */
function savedFileName(output: string) {
  return /^Saved (.+) \([^()]*, \d+ bytes\) to /mu.exec(output)?.[1] ?? null;
}

export function ThreadMcpDownloadCard({ server, url, name, outcome, output }: {
  server: string;
  url: string;
  name: string | null;
  outcome: "inProgress" | "completed" | "failed";
  output: string;
}) {
  const file = (outcome === "completed" ? savedFileName(output) : null) ?? name;
  const status = outcome === "inProgress" ? "Downloading a file" : outcome === "completed" ? "Downloaded a file" : "Download failed";
  return <RecordCard header={<span className="flex min-w-0 items-center gap-1.5">
    <span className={`inline-flex shrink-0 items-center gap-1.5 font-medium ${outcome === "failed" ? "text-danger" : "text-text"}`}>
      <DownloadIcon size={14} />{status}
    </span>
    <span className="text-fg/muted">from</span>
    <code className="min-w-0 truncate text-[0.85em] text-fg/muted">{server}</code>
  </span>}>
    <div className="flex flex-col gap-1 bg-recess px-3.5 py-3">
      {file ? <span className="break-all text-base font-semibold text-text">{file}</span> : null}
      <code className="break-all text-[0.8rem] text-fg/muted">{url}</code>
      {outcome === "failed" && output.trim() ? <p role="alert" className="m-0 mt-1 text-sm text-danger">{output.trim()}</p> : null}
    </div>
  </RecordCard>;
}

/** The transcript's frame for an MCP permission, download or subscription record: a status line over its recessed subject. */
function RecordCard({ header, children }: { header: ReactNode; children: ReactNode }) {
  return <div className="overflow-hidden rounded-[0.95rem] border border-fg-alpha/10">
    <div className="flex items-center gap-3 px-3.5 py-2 text-sm">{header}</div>
    {children}
  </div>;
}

function attemptsLabel(count: number) {
  return `${count} failed ${count === 1 ? "attempt" : "attempts"}`;
}

/**
 * The step row's disclosure only toggles: its own body stays empty, and the frame's `data-open` reveals the `data-record-detail`
 * parts in the body below, so the line and everything already shown keep their place and size.
 */
const RECORD_FRAME_CLASS = `
  w-full overflow-hidden rounded-[0.95rem] border border-fg-alpha/10 px-3.5 [--thread-step-row-py:initial]
  [&>details>div]:hidden
  [&:not([data-open])_[data-record-detail]]:hidden
`;

/**
 * A transcript record: a step line over a body that only grows while `open`. A `toggle` makes the line a disclosure that drives
 * it, as every transcript card opens; without one the line is static.
 */
function RecordFrame({ step, open, toggle, children }: {
  step: Omit<ComponentProps<typeof ThreadStepRow>, "children" | "bodyInset" | "open" | "onOpenChange">;
  open: boolean;
  toggle: ((open: boolean) => void) | null;
  children: ReactNode;
}) {
  return <article className={RECORD_FRAME_CLASS} data-open={open ? "" : undefined} data-thread-card="true">
    {toggle ? <ThreadStepRow {...step} onOpenChange={toggle} open={open}><></></ThreadStepRow> : <ThreadStepRow {...step} />}
    <div className="-mx-3.5">{children}</div>
  </article>;
}

/**
 * A subscription's transcript record (subscribed or edited): one step line over the subscription card, whose head shows closed and
 * whose other sections open with the line; failed attempts folded before it show at its top through their own count in the line.
 */
function SubscriptionRecord({ icon, iconClassName, label, subscription, agents, reason }: {
  icon: ReactNode;
  iconClassName?: string;
  label: string;
  subscription: Subject<"mcpSubscription">;
  agents: ThreadPermissionAgents | null;
  reason?: ReactNode;
}) {
  const history = useContext(ThreadCardHistoryContext);
  /**
   * Two independent toggles: the line opens the record, the attempts count shows the failures; details show while either is on.
   * While failures hold the details open the line would change nothing visible, so it stays static.
   */
  const [recordOpen, setRecordOpen] = useState(useContext(ThreadExpandedContext));
  const [failuresShown, setFailuresShown] = useState(false);
  const openable = Boolean(history) || presentSections(subscription).size > 1;
  const attempts = history?.failedAttempts ? attemptsLabel(history.failedAttempts) : null;
  return <RecordFrame open={recordOpen || failuresShown} toggle={openable && !failuresShown ? setRecordOpen : null} step={{
    icon,
    ...iconClassName ? { iconClassName } : {},
    label,
    meta: [attempts ? <button aria-expanded={failuresShown} className="cursor-pointer hover:text-text" key="attempts"
      onClick={() => setFailuresShown(shown => !shown)} type="button">{attempts}</button> : null],
    ...reason ? { subject: <span className="flex min-w-0 items-center gap-1.5">{reason}</span> } : {},
  }}>
    <McpSubscriptionCard agents={agents} failures={history && failuresShown ? history.content : null} inRecord rounded={false}
      subscription={subscription} />
  </RecordFrame>;
}

const EDIT_SUBSCRIPTION_STATUS = {
  inProgress: { edited: "Editing notes", cleared: "Clearing notes" },
  completed: { edited: "Edited notes", cleared: "Cleared notes" },
} as const;

/**
 * A completed edit, drawn as the subscription's record with its new notes; while running, only the notes it sends. Failed edits are
 * run steps, never this card.
 */
export function ThreadMcpEditSubscriptionCard({ agents = null, deliveryDetails, outcome, subscription }: {
  agents?: ThreadPermissionAgents | null;
  deliveryDetails: string;
  outcome: "inProgress" | "completed";
  subscription: Subject<"mcpSubscription"> | null;
}) {
  const label = EDIT_SUBSCRIPTION_STATUS[outcome][deliveryDetails ? "edited" : "cleared"];
  if (subscription && outcome === "completed") {
    return <SubscriptionRecord agents={agents} icon={<SquarePenIcon size={16} />} label={label} subscription={subscription} />;
  }
  return <RunningEdit deliveryDetails={deliveryDetails} label={label} outcome={outcome} />;
}

/** An edit with no subscription to draw yet (running, or from a daemon that returns none): its line over the notes it sends. */
function RunningEdit({ deliveryDetails, label, outcome }: { deliveryDetails: string; label: string; outcome: "inProgress" | "completed" }) {
  return <RecordFrame open={false} toggle={null} step={{
    icon: <SquarePenIcon size={16} />,
    label,
    ...outcome === "inProgress" ? { progress: { state: "inProgress" } } : {},
  }}>
    {deliveryDetails ? <div className="bg-recess px-3.5 py-3"><Notes text={deliveryDetails} /></div> : null}
  </RecordFrame>;
}

export function ThreadPermissionDecisionCard({ subject, agents = null, reason, approved }: {
  subject: ThreadPermissionRequestSubject;
  agents?: ThreadPermissionAgents | null;
  reason: string;
  approved: boolean;
}) {
  const labels = DECISION_LABELS[subject.kind];
  const status = <span className={`inline-flex shrink-0 items-center gap-1 font-medium ${approved ? "text-success" : "text-danger"}`}>
    {approved ? <CheckIcon size={14} /> : <XIcon size={14} />}{approved ? labels.approved : labels.denied}
  </span>;
  const rest = <>
    {subject.requester && subject.requester !== agents?.threadId ? <span className="shrink-0 text-fg/muted">
      for <ThreadRequester agents={agents} threadId={subject.requester} />
    </span> : null}
    {reason && subject.kind !== "network" ? <span className="min-w-0 flex-1 truncate text-fg/muted" {...tooltip(reason, { whenClipped: true })}>{reason}</span> : null}
  </>;
  if (subject.kind === "mcpSubscription") {
    return <SubscriptionRecord agents={agents} icon={approved ? <CheckIcon size={16} /> : <XIcon size={16} />}
      iconClassName={approved ? "text-success" : "text-danger"} label={approved ? labels.approved : labels.denied}
      reason={rest} subscription={subject} />;
  }
  return <RecordCard header={<>{status}{rest}</>}>
    <SubjectCard agents={agents} subject={subject} rounded={false} />
  </RecordCard>;
}
