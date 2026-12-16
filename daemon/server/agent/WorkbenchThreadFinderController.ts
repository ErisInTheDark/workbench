/*
 * Exports:
 * - WorkbenchThreadFinderPorts: workspace search, thread summaries, full entries, runtime, pending approvals and project names.
 * - ThreadListRequestSchema/ThreadShowRequestSchema: the `thread list` and `thread show` command bodies.
 * - default WorkbenchThreadFinderController: answer `thread list` (search-owner hits, scoped like app search, labelled and counted
 *   like sidebar rows, most urgent first without a query) and `thread show` (one thread's status row: questions with their request
 *   keys, approvals, goal, todos, slices, Git work, subscriptions, grants, skills and shells).
 */
import { z } from "workbench-shared/schema";
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { NetworkGrant } from "workbench-shared/workbench/network/network-grants";
import { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import type {
  WorkbenchSearchRequest, WorkbenchSearchResponse, WorkbenchSearchResult, WorkbenchSearchThreadFilter,
} from "workbench-shared/workbench/search/workbench-search";
import type {
  ThreadRuntime, WorkbenchThreadSidebarEntry, WorkbenchUserInputRequestSchema,
} from "workbench-shared/workbench/thread/thread-state";
import {
  describeThreadStatus, THREAD_STATUS_LABELS, threadAttentionLabel, threadRowCountLabel, threadRowCounts,
  type ThreadRowCountId, type ThreadStatus,
} from "workbench-shared/workbench/thread/thread-status";
import type { LocatedThreadSummary } from "workbench-shared/workbench/thread/thread-summary";
import type { WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import { THREAD_LIST_HAS, THREAD_LIST_STATUSES, type ThreadListStatus } from "../lib/workbench/commands/thread-command-definitions";

type FullEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;

export interface WorkbenchThreadFinderPorts {
  resolveCaller(threadId: string, cwd: string): Promise<{ threadId: WorkbenchThreadId; projectId: ProjectId }>;
  search(request: WorkbenchSearchRequest): Promise<WorkbenchSearchResponse>;
  readSummary(threadId: string): Promise<LocatedThreadSummary | null>;
  readEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<FullEntry | null>;
  readRuntime(entry: FullEntry): Promise<ThreadRuntime | null>;
  pendingApprovals(threadId: string): ReadonlyArray<{ requestKey: string; subject: WorkbenchApprovalSubject }>;
  projectName(projectId: string): string | null;
  now(): number;
}

const OPEN_STATUSES: readonly ThreadListStatus[] = ["needs-attention", "working", "waiting", "proposed-commit", "done", "stopped"];

const caller = { callerThreadId: z.string().min(1), cwd: z.string().min(1) };
export const ThreadListRequestSchema = z.object({
  ...caller,
  query: z.string().trim().max(500).optional(),
  statuses: z.array(z.enum(THREAD_LIST_STATUSES)).max(THREAD_LIST_STATUSES.length).optional(),
  has: z.array(z.enum(THREAD_LIST_HAS)).max(THREAD_LIST_HAS.length).optional(),
  subagents: z.boolean().optional(),
  projectIds: z.array(z.string().min(1)).min(1).max(64).optional(),
  allProjects: z.boolean().optional(),
  since: z.number().int().nonnegative().optional(),
  until: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(64).optional(),
}).strict();
export const ThreadShowRequestSchema = z.object({ ...caller, threadIds: z.array(z.string().min(1)).min(1).max(10) }).strict();

const SEARCH_PAGE = 50;
/** Without a query every match is ranked by urgency, so the whole scoped list is read; this bounds it. */
const UNRANKED_LIMIT = 1_000;
const DEFAULT_LIMIT = 20;

const STATUS_OF: Record<ThreadStatus["kind"], ThreadListStatus> = {
  compacting: "waiting", waitingForEvents: "waiting", waiting: "waiting", resumes: "waiting", reconnecting: "waiting",
  proposedCommit: "proposed-commit", needsAttention: "needs-attention", working: "working", stopped: "stopped",
  committed: "done", done: "done", completed: "done",
};
/** Lower comes first: what needs the user, then what is ready to review, then everything still moving. */
const URGENCY: Record<ThreadListStatus, number> = {
  "needs-attention": 0, "proposed-commit": 1, done: 2, stopped: 3, waiting: 4, working: 5, settled: 6, archived: 7,
};
const HAS_COUNT: Partial<Record<typeof THREAD_LIST_HAS[number], ThreadRowCountId>> = {
  questionnaires: "questionnaires", todos: "todos", feedback: "feedback", proposals: "proposals", claims: "claims", stash: "stash",
  "held-messages": "heldAgentMessages",
};

interface Hit {
  result: Extract<WorkbenchSearchResult, { kind: "thread" }>;
  located: LocatedThreadSummary | null;
  status: ThreadListStatus | null;
  described: ThreadStatus | null;
  snoozed: boolean;
}

function plain(body: string, status = 200) {
  return new Response(`${body.trimEnd()}\n`, { status, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}

function age(now: number, at: number) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function encodeCursor(offset: number) { return Buffer.from(JSON.stringify({ offset })).toString("base64url"); }
function decodeCursor(cursor: string | undefined) {
  if (!cursor) return 0;
  try {
    const offset = (JSON.parse(Buffer.from(cursor, "base64url").toString()) as { offset?: unknown }).offset;
    if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) return offset;
  } catch { /* reported below */ }
  throw new Error("Invalid --cursor; pass the one a previous page printed.");
}

function placement(statuses: readonly ThreadListStatus[], status: "settled" | "archived"): WorkbenchSearchThreadFilter["archived"] {
  if (!statuses.includes(status)) return "exclude";
  return statuses.every(candidate => candidate === status || (status === "settled" && candidate === "archived")) ? "only" : "include";
}

function questionLines(request: z.infer<typeof WorkbenchUserInputRequestSchema>, indent: string) {
  return [
    ...request.permission ? [`${indent}permission: ${JSON.stringify(request.permission)}`] : [],
    ...request.questions.flatMap(question => [
      `${indent}${question.id}: ${question.question}${question.allowOther ? " (free text allowed)" : ""}`,
      ...question.options.map(option => `${indent}  - ${option.label}${option.description ? `: ${option.description}` : ""}`),
    ]),
  ];
}

export default class WorkbenchThreadFinderController {
  constructor(private readonly ports: WorkbenchThreadFinderPorts) {}

  async list(body: object) {
    const parsed = ThreadListRequestSchema.safeParse(body);
    if (!parsed.success) return plain(`Invalid thread list.\n${parsed.error.issues.map(issue => issue.message).join("\n")}`, 400);
    const input = parsed.data;
    const me = await this.ports.resolveCaller(input.callerThreadId, input.cwd);
    const statuses = input.statuses?.length ? input.statuses : OPEN_STATUSES;
    const filter: WorkbenchSearchThreadFilter = {
      archived: placement(statuses, "archived"),
      settled: placement(statuses, "settled"),
      subagents: input.subagents ?? false,
      ...input.allProjects ? {} : { projectIds: input.projectIds ?? [me.projectId] },
      ...input.since !== undefined ? { activeSince: input.since } : {},
      ...input.until !== undefined ? { activeUntil: input.until } : {},
    };
    const limit = input.limit ?? DEFAULT_LIMIT;
    let offset: number;
    try { offset = decodeCursor(input.cursor); }
    catch (error) { return plain(error instanceof Error ? error.message : String(error), 400); }
    const query = input.query ?? "";
    const keep = (hit: Hit) => (hit.status !== null && statuses.includes(hit.status)) && this.matchesHas(hit, input.has ?? []);

    const page: Hit[] = [];
    let next: number | null = null;
    let corrections: WorkbenchSearchResponse["corrections"];
    let truncated = false;
    if (query) {
      // Ranked hits page through the search owner; the cursor is the next search offset to read.
      let cursor = offset;
      for (;;) {
        const response = await this.ports.search({ projectId: me.projectId, query, kinds: ["thread"], threads: filter, offset: cursor, limit: SEARCH_PAGE });
        corrections ??= response.corrections;
        const hits = await this.hits(response.results);
        for (const [index, hit] of hits.entries()) {
          if (page.length === limit) { next = cursor + index; break; }
          if (keep(hit)) page.push(hit);
        }
        if (next !== null) break;
        cursor += hits.length;
        if (!response.more || !hits.length) break;
      }
    } else {
      const all: Hit[] = [];
      for (let cursor = 0; ; cursor += SEARCH_PAGE) {
        const response = await this.ports.search({ projectId: me.projectId, query: "", kinds: ["thread"], threads: filter, offset: cursor, limit: SEARCH_PAGE });
        all.push(...(await this.hits(response.results)).filter(keep));
        if (!response.more) break;
        if (cursor + SEARCH_PAGE >= UNRANKED_LIMIT) { truncated = true; break; }
      }
      all.sort((left, right) => this.urgency(left) - this.urgency(right) || right.result.score! - left.result.score!);
      page.push(...all.slice(offset, offset + limit));
      if (all.length > offset + limit) next = offset + limit;
    }

    const now = this.ports.now();
    const lines = [
      ...corrections?.length ? [`Searched ${corrections.map(({ from, to }) => `"${from}" as "${to}"`).join(", ")}.`] : [],
      ...truncated ? [`Only the ${UNRANKED_LIMIT} most recent matches were ranked; narrow with --project, --since or --query.`] : [],
      ...page.flatMap(hit => this.renderRow(hit, me.threadId, now)),
      ...page.length ? [] : ["No threads match."],
      ...next !== null ? [`More: wb thread list ... --cursor ${encodeCursor(next)}`] : [],
    ];
    return plain(lines.join("\n"));
  }

  async show(body: object) {
    const parsed = ThreadShowRequestSchema.safeParse(body);
    if (!parsed.success) return plain(`Invalid thread show.\n${parsed.error.issues.map(issue => issue.message).join("\n")}`, 400);
    const me = await this.ports.resolveCaller(parsed.data.callerThreadId, parsed.data.cwd);
    const now = this.ports.now();
    const sections = await Promise.all(parsed.data.threadIds.map(async threadId => {
      const located = await this.ports.readSummary(threadId);
      if (!located) return [`thread ${threadId}: not found on this daemon (thread_summary reaches other daemons)`];
      const row = located.summary.row;
      const entry = await this.ports.readEntry(located.projectId, row.threadId);
      const runtime = entry ? await this.ports.readRuntime(entry) : null;
      return this.renderShow(located, entry, runtime, me.threadId, now);
    }));
    return plain(sections.map(section => section.join("\n")).join("\n\n"));
  }

  private async hits(results: readonly WorkbenchSearchResult[]): Promise<Hit[]> {
    const threads = results.filter((result): result is Hit["result"] => result.kind === "thread");
    return await Promise.all(threads.map(async result => {
      const located = await this.ports.readSummary(result.threadId).catch(() => null);
      const row = located?.summary.row ?? null;
      if (!row) return { result, located: null, status: null, described: null, snoozed: false };
      const described = describeThreadStatus(row, located!.summary.facts, threadAttentionLabel(row));
      const topLevel = row.entryKind === "thread";
      const status: ThreadListStatus = topLevel && row.metadata.archived ? "archived"
        : row.lifecycle.settled ? "settled" : STATUS_OF[described.kind];
      return { result, located, status, described, snoozed: topLevel && row.metadata.snoozed };
    }));
  }

  private matchesHas(hit: Hit, has: readonly typeof THREAD_LIST_HAS[number][]) {
    if (!has.length) return true;
    if (!hit.located) return false;
    const row = hit.located.summary.row;
    const counts = threadRowCounts(row, hit.located.summary.facts);
    return has.every(wanted => {
      if (wanted === "approvals") return this.ports.pendingApprovals(row.threadId).length > 0;
      if (wanted === "task-slices") return (hit.located!.summary.facts.pendingTaskSliceCount ?? 0) > 0;
      if (wanted === "questionnaires") return counts.questionnaires > 0 || Boolean("pendingQuestionnaire" in row && row.pendingQuestionnaire);
      return counts[HAS_COUNT[wanted]!] > 0;
    });
  }

  /** Snoozed attention waits behind everything awake. */
  private urgency(hit: Hit) {
    if (hit.status === null) return Number.MAX_SAFE_INTEGER;
    return hit.status === "needs-attention" && hit.snoozed ? URGENCY.working + 0.5 : URGENCY[hit.status];
  }

  private statusLabel(hit: Pick<Hit, "status" | "described">, now: number) {
    if (!hit.described) return "State unavailable";
    if (hit.status === "archived") return "Archived";
    if (hit.status === "settled") return "Settled";
    const { kind, attention, resumeAt } = hit.described;
    if (kind === "resumes") return `Resumes in ${age(resumeAt!, now)}`;
    return attention ? `${THREAD_STATUS_LABELS[kind]}: ${attention}` : THREAD_STATUS_LABELS[kind];
  }

  private describeRow(located: LocatedThreadSummary | null, threadId: string, title: string, projectId: string, activityAt: number,
    hit: Pick<Hit, "status" | "described" | "snoozed">, me: string, now: number) {
    const project = this.ports.projectName(projectId) ?? projectId;
    const snoozed = hit.snoozed ? " (snoozed)" : "";
    const lead = `${this.statusLabel(hit, now)}${snoozed}  ${age(now, activityAt)}  ${threadId}  ${JSON.stringify(title)}  (${project})${threadId === me ? " (you)" : ""}`;
    const row = located?.summary.row;
    const counts = row ? threadRowCounts(row, located!.summary.facts) : null;
    const details = counts ? (Object.entries(counts) as [ThreadRowCountId, number][]).flatMap(([id, count]) => count ? [threadRowCountLabel(id, count)] : []) : [];
    const parent = row?.entryKind === "subagent" ? `subagent ${JSON.stringify(row.name)} of ${row.parentThreadId}` : null;
    return [lead, ...parent ? [`  ${parent}`] : [], ...details.length ? [`  ${details.join(" · ")}`] : []];
  }

  private renderRow(hit: Hit, me: string, now: number) {
    const { result, located } = hit;
    const lines = this.describeRow(located, result.threadId, located?.summary.row.title ?? result.title, located?.projectId ?? result.projectId,
      located?.summary.row.activityAt ?? 0, hit, me, now);
    if (result.excerpt) lines.push(`  > ${result.excerpt.role}: ${result.excerpt.text.replace(/\s+/gu, " ")}`);
    return lines;
  }

  private renderShow(located: LocatedThreadSummary, entry: FullEntry | null, runtime: ThreadRuntime | null, me: string, now: number) {
    const row = located.summary.row;
    const described = describeThreadStatus(row, located.summary.facts, threadAttentionLabel(row));
    const status: ThreadListStatus = row.entryKind === "thread" && row.metadata.archived ? "archived"
      : row.lifecycle.settled ? "settled" : STATUS_OF[described.kind];
    const snoozed = row.entryKind === "thread" && row.metadata.snoozed;
    const lines = this.describeRow(located, row.threadId, row.title, located.projectId, row.activityAt, { status, described, snoozed }, me, now);
    const section = (title: string, body: string[]) => body.length ? [`${title}:`, ...body] : [];
    const pending = entry && "pendingQuestionnaire" in entry ? entry.pendingQuestionnaire ?? null : null;
    lines.push(...section("Waiting on questionnaire", pending ? [`  request ${pending.requestKey}: ${pending.request.title}`, ...questionLines(pending.request, "    ")] : []));
    lines.push(...section("Background questionnaires", (runtime?.backgroundQuestionnaires ?? []).flatMap(asked => [
      `  #${asked.id} request ${asked.requestKey}: ${asked.request.title}${asked.waiting ? " (agent waiting)" : ""}`, ...questionLines(asked.request, "    "),
    ])));
    lines.push(...section("Pending approvals", this.ports.pendingApprovals(row.threadId).map(({ requestKey, subject }) =>
      `  request ${requestKey}: ${JSON.stringify(subject)}`)));
    if (runtime?.goal) lines.push(`Goal: ${runtime.goal.objective}`);
    lines.push(...section("Todos", (runtime?.todos ?? []).map(todo => `  #${todo.id}${todo.required ? " (required)" : ""}: ${todo.text}`)));
    lines.push(...section("Task slices", (runtime?.taskSlices ?? []).map(slice => `  ${slice.id}: ${slice.title} (${slice.state})`)));
    const arc = row.gitArc;
    lines.push(...section("Git arc", arc ? [
      `  phase ${arc.phase}`,
      ...arc.proposals.map(proposal => `  proposal ${proposal.proposalId}: ${proposal.status}${proposal.rootId ? ` (root ${proposal.rootId})` : ""}`),
    ] : []));
    lines.push(...section("Event subscriptions", (runtime?.eventSubscriptions ?? []).map(subscription =>
      `  ${subscription.server}/${subscription.event} up to ${subscription.maxPerHour}/h`)));
    lines.push(...section("Network grants", (runtime?.networkHistory ?? []).filter(grant => grant.revokedAt === null)
      .map(grant => `  ${NetworkGrant.targetLabel(grant.target)} on ${grant.target.hostname}`)));
    lines.push(...section("Thread grants", (runtime?.grants ?? []).filter(grant => grant.revokedAt === null)
      .map(grant => `  ${ThreadGrant.label(grant.subject)}`)));
    lines.push(...section("Skills", (runtime?.skills ?? []).map(skill => `  ${skill.name}`)));
    lines.push(...section("Running shells", (runtime?.backgroundShells ?? []).map(shell => `  ${shell.reference}: ${shell.command ?? "(command not kept)"}`)));
    lines.push(...section("Addressed feedback", (runtime?.addressedFeedback ?? []).map(feedback => `  ${JSON.stringify(feedback)}`)));
    return lines;
  }
}
