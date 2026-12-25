/*
 * Exports:
 * - WorkbenchEventDisplay: how one of Workbench's own events draws: its icon, a plain summary for the person deciding, and its
 *   delivered payload.
 * - workbenchEventDisplay: that display for a server's event, or null for other servers' events and events not known here.
 * - eventTimeLabel: an event time as the user's locale writes a medium date and short time.
 */
import type { ComponentType, ReactNode } from "react";
import { z } from "workbench-shared/schema";
import { WORKBENCH_MCP_SERVER_NAME } from "workbench-shared/workbench/mcp/mcp-server-settings";
import type { JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import Chip from "../../ui/Chip";
import RecessedCode from "../../ui/RecessedCode";
import {
  AlarmClockIcon, CheckIcon, GitArcWaitIcon, GitCommitIcon, MegaphoneIcon, TerminalIcon, XIcon, type IconProps,
} from "../workbench-icons";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import ThreadRequester, { type ThreadPermissionAgents } from "./ThreadRequester";

export interface WorkbenchEventDisplay {
  Icon: ComponentType<IconProps>;
  /** Replaces the agent-facing event description for the person deciding. */
  summary: string;
  /**
   * What one delivered payload adds for a person beyond its card's heading and time (null when nothing); undefined when the
   * payload is not the shape this event sends.
   */
  received(data: JsonValue, agents: ThreadPermissionAgents | null): ReactNode | undefined;
}

export function eventTimeLabel(at: string) {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at : time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function display<Payload>(
  Icon: ComponentType<IconProps>, summary: string, payload: z.ZodType<Payload>,
  draw: (data: Payload, agents: ThreadPermissionAgents | null) => ReactNode,
): WorkbenchEventDisplay {
  return {
    Icon, summary,
    received: (data, agents) => {
      const parsed = payload.safeParse(data);
      return parsed.success ? draw(parsed.data, agents) : undefined;
    },
  };
}

const MINUTE_MS = 60_000;
const line = "m-0 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-text";

const FeedbackReportSchema = z.object({ id: z.number(), title: z.string(), category: z.string() });

function FeedbackReportLine({ report }: { report: z.infer<typeof FeedbackReportSchema> }) {
  return <><Chip>{report.category}</Chip><span className="min-w-0 [overflow-wrap:anywhere]">{report.title}</span></>;
}

const FEEDBACK = display(MegaphoneIcon, "Wake when feedback is filed here, or once unaddressed feedback piles up.",
  z.union([
    z.object({ report: FeedbackReportSchema }),
    z.object({ threshold: z.number(), total: z.number(), count: z.number(), reports: z.array(FeedbackReportSchema) }),
  ]),
  data => "report" in data
    ? <p className={line}><FeedbackReportLine report={data.report} /></p>
    : <div className="flex min-w-0 flex-col gap-1.5">
      <p className={line}>
        {data.count} unaddressed {data.count === 1 ? "report" : "reports"}
        <Chip>importance {data.total} of {data.threshold}</Chip>
      </p>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {data.reports.map(report => <li className={line} key={report.id}><FeedbackReportLine report={report} /></li>)}
      </ul>
    </div>);

/** Workbench's own events, which present their arguments and need no server name or delivery limit. */
const WORKBENCH_EVENTS: Record<string, WorkbenchEventDisplay> = {
  timer: display(AlarmClockIcon, "Wake at the time shown, or on the schedule shown.",
    z.object({ at: z.string(), firedAt: z.string() }),
    data => {
      const lateMinutes = Math.floor((Date.parse(data.firedAt) - Date.parse(data.at)) / MINUTE_MS);
      return lateMinutes >= 1 ? <p className={line}><span className="text-fg/muted">Fired {lateMinutes} min late; due</span>{eventTimeLabel(data.at)}</p> : null;
    }),
  script: display(TerminalIcon, "Wake when this sandboxed command exits other than code 0.",
    z.object({ exitCode: z.number().nullable(), output: z.string() }),
    data => <div className="flex min-w-0 flex-col gap-1.5">
      <p className={line}><Chip icon={XIcon}>{data.exitCode === null ? "could not run" : `exit ${data.exitCode}`}</Chip></p>
      {data.output.trim() ? <RecessedCode className="block max-h-40 overflow-y-auto">{data.output.trim()}</RecessedCode> : null}
    </div>),
  "threads.done": display(GitArcWaitIcon, "Wake once the threads below stop working.",
    z.object({
      mode: z.enum(["any", "all"]),
      threads: z.array(z.object({ threadId: z.string(), title: z.string().nullable(), state: z.string() })),
    }),
    (data, agents) => <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {data.threads.map(thread => <li className={line} key={thread.threadId}>
        {thread.title && agents?.threadId !== thread.threadId
          ? <WorkbenchThreadButton fallback={<span className="font-medium">{thread.title}</span>} inline threadId={thread.threadId} />
          : <ThreadRequester agents={agents} threadId={thread.threadId} />}
        <Chip {...thread.state === "working" ? {} : { icon: CheckIcon }}>{thread.state}</Chip>
      </li>)}
    </ul>),
  feedback: FEEDBACK,
  // Former name: subscriptions and delivered cards stored before the rename.
  "feedback.accumulated": FEEDBACK,
  proposals: display(GitCommitIcon, "Wake when proposals are made or accepted.",
    z.object({
      threadId: z.string(), threadTitle: z.string(), proposalId: z.string(), status: z.string(),
      title: z.string().nullable(), commitSha: z.string().nullable(),
    }),
    (data, agents) => <p className={line}>
      <Chip>{data.status}</Chip>
      <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{data.title ?? data.proposalId}</span>
      <span className="text-fg/muted">by</span><ThreadRequester agents={agents} threadId={data.threadId} />
    </p>),
};

export function workbenchEventDisplay(subscription: { server: string; event: string }) {
  return subscription.server === WORKBENCH_MCP_SERVER_NAME ? WORKBENCH_EVENTS[subscription.event] ?? null : null;
}
