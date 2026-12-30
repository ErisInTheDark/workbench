/*
 * Exports:
 * - McpToolCard: recessed card naming one MCP server tool, with its markdown description clamped to three lines until expanded and any
 *   attempted call arguments.
 * - ThreadPermissionRequestSubject: a pending permission subject, with network targets marked by whether this app reaches their daemon.
 * - ThreadPermissionRequestPanel: the composer's pending permission request, titled as a question naming the agent the answer reaches
 *   (universal ones, sign-in and adding a server, stay unnamed); Approve, Always (MCP tool calls, event subscriptions, delegated actions
 *   and Git push, commit and history edits) and Deny (Shift: Stop) render into the composer's action slot. Network requests show the
 *   target as the app draws it and what each side gets instead of the agent's reason; approval stays disabled when this app cannot reach
 *   the target's daemon. Register requests warn that the command runs unsandboxed. Git asks chip a push's new branch and upstream
 *   change and count every commit, showing the listed ones as the transcript's
 *   commit cards in a capped scroller, a rewrite's replaced commits above their replacements; event subscriptions draw as their card and carry a help button
 *   opening MCP server settings.
 * - ThreadPermissionDecisionCard: the transcript's record of an answered permission request, naming the agent it reached and the
 *   personal agent that decided it for the user; a subscription's record shows its heading closed and opens on tap to the rest.
 * - ThreadMcpDownloadCard: the transcript's record of an `mcp_download`: status and server, then the file name and source URL.
 * - ThreadMcpEditSubscriptionCard: a completed or running `mcp_edit_subscription`, drawn as the subscribe record is, its line naming
 *   what changed; failed attempts folded before it open on request.
 */
"use client";

import { useContext, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { NetworkTarget } from "workbench-shared/workbench/network/network-access";
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import type { ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import ThreadDelegateAttribution from "./ThreadDelegateAttribution";

import Chip from "../../ui/Chip";
import ClampedText from "../../ui/ClampedText";
import IconButton from "../../ui/IconButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { mcpToolLabel } from "../../../workbench/mcp-tool-label";
import ThreadRequester, { requesterAgentName, ThreadRequesterAgent, type ThreadPermissionAgents } from "./ThreadRequester";
import { summarizeGitArcChanges } from "workbench-shared/workbench/git/git-arc-change-totals";
import ThreadCheckpointCommitCard from "./ThreadCheckpointCommitCard";
import ThreadGitArcChangeTotals from "./ThreadGitArcChangeTotals";
import type { GitGatedAction } from "workbench-shared/workbench/thread/thread-grants";
import { openCenteredMcpSignInPopup } from "../../../workbench/mcp-sign-in-popup";
import MarkdownRender from "../../ui/MarkdownRender";
import PrimaryButton from "../../ui/PrimaryButton";
import ContextMenuCapability from "../ContextMenuCapability";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import {
  ArrowUpIcon, BookBookmarkIcon, BotIcon, CheckCheckIcon, CheckIcon, CircleQuestionMarkIcon, CopyIcon, DownloadIcon, FileIcon, FolderInputIcon, GitBranchIcon,
  GitCommitIcon, GitRebaseIcon, HomeIcon, KeyRoundIcon, LinkIcon, LockIcon,
  MegaphoneIcon, NetworkIcon, ProjectIcon, SendHorizontalIcon, ShieldAlertIcon, SquareIcon, SquarePenIcon, TerminalIcon, XIcon,
  type IconProps,
} from "../workbench-icons";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import McpSubscriptionCard, { SubscriptionNotes, presentSubscriptionSections } from "./McpSubscriptionCard";
import NetworkTargetDisplay from "./NetworkTargetDisplay";
import ThreadCardHistoryContext from "./ThreadCardHistoryContext";
import ThreadExpandedContext from "./ThreadExpandedContext";
import ThreadStepRow from "./ThreadStepRow";

type Subject<Kind extends WorkbenchPermissionSubject["kind"]> = Extract<WorkbenchPermissionSubject, { kind: Kind }>;

export type ThreadPermissionRequestSubject =
  | Exclude<WorkbenchPermissionSubject, { kind: "network" }>
  /** `reachable` is false when this app cannot reach the target's daemon, so it cannot write the grant there. */
  | (Subject<"network"> & { reachable: boolean });

type DecisionLabels = { approved: string; denied: string };
type RequestKind = ThreadPermissionRequestSubject["kind"];
type RequestSubject<Kind extends RequestKind> = Extract<ThreadPermissionRequestSubject, { kind: Kind }>;

/** A Git action in full ("Allow Wren to push to remote?") and short ("Always let Wren push"). */
const GIT_PROMPTS: Record<GitGatedAction, { full: string; short: string }> = {
  push: { full: "push to remote", short: "push" },
  commit: { full: "commit directly", short: "commit" },
  history: { full: "edit history", short: "edit history" },
  clone: { full: "copy this project to another device", short: "copy projects" },
  submodule: { full: "change submodules", short: "change submodules" },
  worktree: { full: "change worktrees", short: "change worktrees" },
};
const NETWORK_TITLES: Record<NetworkTarget["kind"], string> = {
  thread: "network with a thread on", folder: "create subagents in a folder on", feedback: "read feedback on",
};

/**
 * How each kind reads. Prompts whose answer reaches only the asking agent name it: a question title, its Always, its record.
 * Universal ones (signing in, adding a server for every agent) stay unnamed, and MCP tools' Always enables the tool for everyone.
 */
interface Prompt<Subject> {
  /** Whether the title and record name the agent; universal kinds name it beside the title only when forwarded. */
  named: boolean;
  title(subject: Subject, name: ReactNode): ReactNode;
  /** What Always says; absent when the kind offers none. */
  always?(subject: Subject, name: string): string;
  decision(subject: Subject, name: string): DecisionLabels;
}

const PROMPTS: { [Kind in RequestKind]: Prompt<RequestSubject<Kind>> } = {
  mcpTool: {
    named: true,
    title: (_subject, name) => <>Allow {name} to call this MCP tool?</>,
    always: () => "Always allow this tool",
    decision: (_subject, name) => ({ approved: `Allowed ${name} to call an MCP tool`, denied: `Didn't let ${name} call an MCP tool` }),
  },
  mcpAuthorization: {
    named: false, title: () => "Sign in to MCP server",
    decision: () => ({ approved: "Signed in to MCP server", denied: "Skipped MCP server sign-in" }),
  },
  mcpConnection: {
    named: true, title: (_subject, name) => <>Allow {name} to connect an MCP server?</>,
    decision: (_subject, name) => ({ approved: `Let ${name} connect an MCP server`, denied: `Didn't let ${name} connect an MCP server` }),
  },
  mcpRegistration: {
    named: false, title: () => "Add MCP server",
    decision: () => ({ approved: "Added MCP server", denied: "Didn't add MCP server" }),
  },
  mcpSubscription: {
    named: true,
    title: (_subject, name) => <>Allow {name} to subscribe to an MCP event?</>,
    always: (_subject, name) => `Always let ${name} subscribe to this event`,
    decision: (_subject, name) => ({ approved: `Subscribed ${name} to an MCP event`, denied: `Didn't subscribe ${name} to an MCP event` }),
  },
  network: {
    named: true,
    title: (subject, name) => <>Allow {name} to {NETWORK_TITLES[subject.target.kind]} {subject.target.hostname}?</>,
    decision: (_subject, name) => ({ approved: `Allowed ${name} network access`, denied: `Denied ${name} network access` }),
  },
  delegation: {
    named: true,
    title: (_subject, name) => <>Let {name} act for you?</>,
    always: (_subject, name) => `Always let ${name} do this for you`,
    decision: (_subject, name) => ({ approved: `Let ${name} act for you`, denied: `Didn't let ${name} act for you` }),
  },
  git: {
    named: true,
    title: (subject, name) => <>Allow {name} to {GIT_PROMPTS[subject.action].full}?</>,
    always: (subject, name) => `Always let ${name} ${GIT_PROMPTS[subject.action].short}`,
    decision: (subject, name) => ({
      approved: `Allowed ${name} to ${GIT_PROMPTS[subject.action].full}`, denied: `Didn't let ${name} ${GIT_PROMPTS[subject.action].short}`,
    }),
  },
};

/** The entry for the subject's own kind, so each entry only ever reads its own subject. */
function promptOf(subject: ThreadPermissionRequestSubject): Prompt<ThreadPermissionRequestSubject> {
  return PROMPTS[subject.kind];
}

const titleOf = (subject: ThreadPermissionRequestSubject, name: ReactNode) => promptOf(subject).title(subject, name);
const alwaysOf = (subject: ThreadPermissionRequestSubject, name: string) => promptOf(subject).always?.(subject, name) ?? null;
const decisionOf = (subject: ThreadPermissionRequestSubject, name: string) => promptOf(subject).decision(subject, name);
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
function NetworkGrants({ kind, name }: { kind: NetworkTarget["kind"]; name: string }) {
  const line = (who: string, capabilities: Capability[]) => <div className="flex min-w-0 flex-wrap items-center gap-1.5">
    <span className="text-[0.8rem] text-fg/muted">{who}</span>
    {capabilities.map(({ Icon, label }) => <Chip icon={Icon} key={label}>{label}</Chip>)}
  </div>;
  return <div className="flex flex-col gap-1.5 px-1">
    {line(`${name.charAt(0).toUpperCase()}${name.slice(1)} gets:`, NETWORK_GRANTS[kind].agent)}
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

/** What a personal agent asks to do for the user: the kind of action, exactly what it will do, and the thread it acts on. */
function DelegationCard({ delegation, rounded = true }: { delegation: Subject<"delegation">; rounded?: boolean }) {
  return <div className={`flex flex-col gap-1.5 bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span className="min-w-0 text-base font-semibold text-text">{ThreadGrant.label({ kind: "delegation", action: delegation.action })}</span>
      {delegation.targetTitle !== undefined ? <Chip className="max-w-full shrink-0" icon={BotIcon}>
        <span className="truncate">{delegation.targetTitle || "Untitled thread"}</span>
      </Chip> : null}
    </div>
    <p className="m-0 whitespace-pre-wrap break-words text-sm text-fg/muted">{delegation.detail}</p>
  </div>;
}

const GIT_ICONS: Record<GitGatedAction, ComponentType<IconProps>> = {
  push: ArrowUpIcon, commit: GitCommitIcon, history: GitRebaseIcon, clone: CopyIcon, submodule: FolderInputIcon,
  worktree: GitBranchIcon,
};

function count(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

type GitApprovalCommit = Subject<"git">["commits"][number];

/** One commit as the transcript draws it: title, line totals and short sha, opening onto its message and per-file totals. */
function GitCommitRow({ commit, sourceItemId }: { commit: GitApprovalCommit; sourceItemId: string }) {
  return <ThreadCheckpointCommitCard density="compact" sourceItemId={sourceItemId} state={{ status: "summary", summary: {
    committedSha: commit.sha, title: commit.title || "No commit subject", description: commit.description,
    changes: commit.changes, totals: summarizeGitArcChanges(commit.changes),
  } }} />;
}

function GitCommitGroup({ commits, heading, id }: { commits: readonly GitApprovalCommit[]; heading: string | null; id: string }) {
  return <div className="min-w-0">
    {heading ? <p className="m-0 mb-0.5 text-[0.8rem] text-fg/muted">{heading}</p> : null}
    {commits.map((commit, index) => <GitCommitRow commit={commit} key={commit.sha ?? index} sourceItemId={`git-approval:${id}:${index}`} />)}
  </div>;
}

/**
 * The Git action an agent asks to take: where in a line, whether a push creates its remote branch or sets the upstream, with
 * how many commits and files, then the listed commits themselves as the
 * transcript's commit cards draw them; a rewrite shows the commits it replaces above the ones replacing them.
 */
function GitCard({ git, rounded = true }: { git: Subject<"git">; rounded?: boolean }) {
  const Icon = GIT_ICONS[git.action];
  const totals = summarizeGitArcChanges(git.commits.flatMap(commit => commit.changes));
  const replacing = git.replaced.length > 0;
  const commitTotal = git.commitTotal ?? git.commits.length;
  const id =`${git.action}:${git.commits[0]?.sha ?? git.summary}`;
  return <div className={`bg-recess px-3.5 py-3 ${rounded ? "rounded-[0.9rem]" : ""}`}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span className="flex min-w-0 items-center gap-2 text-base font-semibold text-text">
        <Icon className="shrink-0 text-fg/60" size={16} /><span className="min-w-0 break-words">{git.summary}</span>
      </span>
      <span className="flex shrink-0 flex-wrap items-center gap-1.5">
        {git.push?.createsBranch ? <Chip icon={GitBranchIcon}>new branch</Chip> : null}
        {git.push?.setsUpstream ? <Chip icon={LinkIcon}>sets upstream</Chip> : null}
        {git.action !== "commit" ? <Chip icon={GitCommitIcon}>
          {replacing ? `${git.replaced.length} into ${commitTotal} commits` : count(commitTotal, "commit")}
        </Chip> : null}
        {totals.files ? <Chip icon={FileIcon}><span className="inline-flex items-baseline gap-1.5">
          {count(totals.files, "file")}<ThreadGitArcChangeTotals totals={totals} />
        </span></Chip> : null}
      </span>
    </div>
    {git.commits.length || replacing ? <div className="scrollbar-hover-reveal scroll-edge-fade-y mt-2 flex max-h-[min(20rem,30dvh)] flex-col gap-2 overflow-y-auto overscroll-contain">
      {replacing ? <GitCommitGroup commits={git.replaced} heading="Replaces" id={`${id}:replaced`} /> : null}
      {git.commits.length ? <GitCommitGroup commits={git.commits} heading={replacing ? "With" : null} id={id} /> : null}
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
    case "delegation": return <DelegationCard delegation={subject} rounded={rounded} />;
    case "git": return <GitCard git={subject} rounded={rounded} />;
  }
}

/**
 * The pending panel's heading, naming the agent the answer reaches: the asking thread's own, or a forwarded request's subagent.
 * Universal kinds keep their plain heading, with a forwarded request's subagent beside it.
 */
function PanelTitle({ subject, agents }: { subject: ThreadPermissionRequestSubject; agents: ThreadPermissionAgents | null }) {
  const forwarded = subject.requester && subject.requester !== agents?.threadId ? subject.requester : null;
  // One span keeps the sentence one flex item of the heading, so its words wrap as text.
  const title = <span>{titleOf(subject, <ThreadRequesterAgent agents={agents} requester={subject.requester} />)}</span>;
  if (!forwarded || promptOf(subject).named) return title;
  return <>{title}<span className="font-normal text-fg/muted">for <ThreadRequester agents={agents} threadId={forwarded} /></span></>;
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
    {tool.callArguments !== undefined ? <div className="scrollbar-hover-reveal mt-2 max-h-40 overflow-y-auto rounded-[0.6rem] bg-fg/4 px-2.5 py-2 font-mono text-[0.8rem] leading-[1.55] text-text">
      <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{tool.callArguments}</code>
    </div> : null}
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
  subject, agents = null, onOpenMcpSettings = null, reason, actionTarget, onDecide, stop, contentClassName,
}: {
  subject: ThreadPermissionRequestSubject;
  /** Classes for the panel's content, such as the sticky composer's pinned height cap. */
  contentClassName?: string | undefined;
  agents?: ThreadPermissionAgents | null;
  /** Opens this thread's machine's MCP server settings, where subscriptions are removed; null where settings cannot open. */
  onOpenMcpSettings?: (() => void) | null;
  reason: string;
  /** The composer's action slot, where Send normally sits. */
  actionTarget: HTMLElement | null;
  /** `always` is offered for attempted MCP tool calls, event subscriptions and delegated actions. */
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
  const agentName = requesterAgentName(agents, subject.requester);
  const always = alwaysOf(subject, agentName);
  // Shift's stop, reachable from Deny's menu by right-click or touch hold.
  const denyMenu: WorkbenchContextMenuDefinition | null = stop && !deciding && !stop.disabled ? {
    id: "permission-deny",
    label: "Deny",
    items: [
      { id: "deny", icon: <XIcon size={16} />, label: "Deny", onSelect: () => { void decide("deny"); } },
      { id: "stop", icon: <SquareIcon size={16} />, label: stop.label, onSelect: stop.run },
    ],
  } : null;
  const actions: ReactNode = <>
    <PrimaryButton type="button" shape="circle" aria-label="Approve" {...tooltip(unreachable ? UNREACHABLE_NETWORK_TARGET : "Approve")}
      disabled={Boolean(deciding) || unreachable} pendingHalo={deciding === "approve"} onClick={() => { void decide("approve"); }}>
      <CheckIcon size={20} />
    </PrimaryButton>
    {always ? <PrimaryButton type="button" shape="circle" aria-label={always}
      {...tooltip(always)} disabled={Boolean(deciding)} pendingHalo={deciding === "always"} onClick={() => { void decide("always"); }}>
      <CheckCheckIcon size={20} />
    </PrimaryButton> : null}
    {shift && stop
      ? <PrimaryButton type="button" shape="circle" aria-label={stop.label} {...tooltip(stop.label)} disabled={stop.disabled}
        pendingHalo={stop.pending} onClick={stop.run}><SquareIcon size={18} /></PrimaryButton>
      : <ContextMenuCapability menu={denyMenu}>
        <PrimaryButton type="button" shape="circle" aria-label="Deny" {...tooltip(stop ? "Deny · Shift to stop" : "Deny")}
          disabled={Boolean(deciding)} pendingHalo={deciding === "deny"} onClick={() => { void decide("deny"); }}>
          <XIcon size={20} />
        </PrimaryButton>
      </ContextMenuCapability>}
  </>;
  const url = subject.kind === "mcpAuthorization" ? subject.url : undefined;
  const network = subject.kind === "network" ? subject.target : null;
  return <div className={`flex flex-col gap-3 px-1 py-1 ${contentClassName ?? ""}`}>
    <div className="flex items-center justify-between gap-2">
      <h3 className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 pl-[var(--composer-lead-inset,0px)] text-[1.02em] font-semibold leading-[1.35] text-text">
        {network ? <NetworkIcon className="shrink-0 text-fg/72" size={18} /> : null}
        <PanelTitle agents={agents} subject={subject} />
      </h3>
      {subject.kind === "mcpSubscription" ? (
        <IconButton display="hover-border" label="Open MCP server settings" size="compact"
          onClick={onOpenMcpSettings ?? undefined} tooltip={SUBSCRIPTION_HELP} tooltipOptions={{ placement: "top" }}>
          <CircleQuestionMarkIcon size={16} />
        </IconButton>
      ) : null}
    </div>
    <SubjectCard agents={agents} subject={subject} onOpen={url ? () => openLink(url) : undefined} />
    {network ? <NetworkGrants kind={network.kind} name={agentName} /> : reason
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
  const openable = Boolean(history) || presentSubscriptionSections(subscription).size > 1;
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

const EDIT_SUBSCRIPTION_VERB = { inProgress: "Editing", completed: "Edited" } as const;

/**
 * A completed edit, drawn as the subscription's record as the edit left it, its line naming what changed; while running, only the
 * notes it sends. Failed edits are run steps, never this card.
 */
export function ThreadMcpEditSubscriptionCard({ agents = null, changed, deliveryDetails, outcome, subscription }: {
  agents?: ThreadPermissionAgents | null;
  /** What the edit sets, such as "title" or "notes". */
  changed: readonly string[];
  /** The notes the edit sends, when it sends any. */
  deliveryDetails: string | null;
  outcome: "inProgress" | "completed";
  subscription: Subject<"mcpSubscription"> | null;
}) {
  const label = `${EDIT_SUBSCRIPTION_VERB[outcome]} ${changed.length ? changed.join(", ") : "subscription"}`;
  if (subscription && outcome === "completed") {
    return <SubscriptionRecord agents={agents} icon={<SquarePenIcon size={16} />} label={label} subscription={subscription} />;
  }
  return <RunningEdit deliveryDetails={deliveryDetails} label={label} outcome={outcome} />;
}

/** An edit with no subscription to draw yet (running, or from a daemon that returns none): its line over the notes it sends. */
function RunningEdit({ deliveryDetails, label, outcome }: { deliveryDetails: string | null; label: string; outcome: "inProgress" | "completed" }) {
  return <RecordFrame open={false} toggle={null} step={{
    icon: <SquarePenIcon size={16} />,
    label,
    ...outcome === "inProgress" ? { progress: { state: "inProgress" } } : {},
  }}>
    {deliveryDetails ? <div className="bg-recess px-3.5 py-3"><SubscriptionNotes text={deliveryDetails} /></div> : null}
  </RecordFrame>;
}

export function ThreadPermissionDecisionCard({ subject, agents = null, reason, approved, delegate = null }: {
  subject: ThreadPermissionRequestSubject;
  agents?: ThreadPermissionAgents | null;
  reason: string;
  approved: boolean;
  /** The personal agent that decided for the user. */
  delegate?: ThreadDelegate | null;
}) {
  const labels = decisionOf(subject, requesterAgentName(agents, subject.requester));
  const namedInLabel = promptOf(subject).named;
  const status = <span className={`inline-flex shrink-0 items-center gap-1 font-medium ${approved ? "text-success" : "text-danger"}`}>
    {approved ? <CheckIcon size={14} /> : <XIcon size={14} />}{approved ? labels.approved : labels.denied}
  </span>;
  // The agent is named under the card, which keeps its own one-line header.
  if (delegate) {
    return <div className="flex flex-col gap-1">
      <ThreadPermissionDecisionCard subject={subject} agents={agents} reason={reason} approved={approved} />
      <ThreadDelegateAttribution align="left" delegate={delegate} />
    </div>;
  }
  const rest = <>
    {!namedInLabel && subject.requester && subject.requester !== agents?.threadId ? <span className="shrink-0 text-fg/muted">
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
