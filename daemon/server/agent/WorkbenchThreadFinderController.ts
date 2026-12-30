/*
 * Exports:
 * - WorkbenchThreadFinderPorts: workspace search, thread summaries, full entries, runtime, pending approvals, project names, and the
 *   same-device app's view of threads and its draft attachments.
 * - ThreadListRequestSchema/ThreadShowRequestSchema/ThreadAttachmentRequestSchema: the `thread list`, `thread show` and
 *   `thread attachment` command bodies.
 * - default WorkbenchThreadFinderController: answer `thread list` (search-owner hits, scoped like app search, labelled and counted
 *   like sidebar rows with the app's snooze, pins and drafts, unsent new-thread drafts beside them, most urgent first without a
 *   query), `thread show` (one thread's status row: questions with their request keys, approvals, goal, todos, slices, Git work,
 *   subscriptions, grants, skills and shells, and from the app its snooze, folder, unsent draft and half-filled answers; or one
 *   new-thread draft) and `thread attachment` (copy one draft attachment into the caller's files).
 */
import { z } from "workbench-shared/schema";
import { WorkbenchThreadIdSchema, type ProjectId, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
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
import type { ThreadSnooze } from "workbench-shared/workbench/thread/thread-snooze";
import type {
  AppAttachmentRequest, AppNewThreadDraft, AppThreadView, AppView, AppViewAnswerDraft, AppViewAttachment, AppViewComposerDraft,
  AppViewRequest,
} from "workbench-shared/workbench/thread/thread-app-view";
import { createComposerReferenceMessage } from "workbench-shared/workbench/thread/composer-reference";
import type { WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import {
  THREAD_LIST_HAS, THREAD_LIST_PRIORITIES, THREAD_LIST_STATUSES, type ThreadListStatus,
} from "../lib/workbench/commands/thread-command-definitions";

type FullEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;

export interface WorkbenchThreadFinderPorts {
  resolveCaller(threadId: string, cwd: string): Promise<{ threadId: WorkbenchThreadId; projectId: ProjectId }>;
  search(request: WorkbenchSearchRequest): Promise<WorkbenchSearchResponse>;
  readSummary(threadId: string): Promise<LocatedThreadSummary | null>;
  readEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<FullEntry | null>;
  readRuntime(entry: FullEntry): Promise<ThreadRuntime | null>;
  pendingApprovals(threadId: string): ReadonlyArray<{ requestKey: string; subject: WorkbenchApprovalSubject }>;
  projectName(projectId: string): string | null;
  /** The same-device app's view; throws when no such app answers. */
  readAppView(request: AppViewRequest, signal: AbortSignal): Promise<AppView>;
  fetchAttachment(request: AppAttachmentRequest, signal: AbortSignal): Promise<{ name: string; path: string }>;
  now(): number;
}

const OPEN_STATUSES: readonly ThreadListStatus[] = ["needs-attention", "working", "waiting", "proposed-commit", "done", "stopped", "draft"];

const caller = { callerThreadId: z.string().min(1), cwd: z.string().min(1) };
export const ThreadListRequestSchema = z.object({
  ...caller,
  query: z.string().trim().max(500).optional(),
  statuses: z.array(z.enum(THREAD_LIST_STATUSES)).max(THREAD_LIST_STATUSES.length).optional(),
  has: z.array(z.enum(THREAD_LIST_HAS)).max(THREAD_LIST_HAS.length).optional(),
  priorities: z.array(z.enum(THREAD_LIST_PRIORITIES)).max(THREAD_LIST_PRIORITIES.length).optional(),
  subagents: z.boolean().optional(),
  projectIds: z.array(z.string().min(1)).min(1).max(64).optional(),
  allProjects: z.boolean().optional(),
  since: z.number().int().nonnegative().optional(),
  until: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(64).optional(),
}).strict();
export const ThreadShowRequestSchema = z.object({ ...caller, threadIds: z.array(z.string().min(1)).min(1).max(10) }).strict();
export const ThreadAttachmentRequestSchema = z.object({ ...caller, threadId: z.string().min(1).max(256), attachmentId: z.string().min(1).max(256) }).strict();

const SEARCH_PAGE = 50;
/** Without a query every match is ranked by urgency, so the whole scoped list is read; this bounds it. */
const UNRANKED_LIMIT = 1_000;
const DEFAULT_LIMIT = 20;

const STATUS_OF: Record<ThreadStatus["kind"], ThreadListStatus> = {
  compacting: "waiting", waitingForClaims: "waiting", waitingForEvents: "waiting", waiting: "waiting", resumes: "waiting", returns: "waiting", reconnecting: "waiting",
  proposedCommit: "proposed-commit", needsAttention: "needs-attention", working: "working", stopped: "stopped",
  committed: "done", done: "done", completed: "done",
};
/** Lower comes first: what needs the user, then what is ready to review or still unsent, then everything still moving. */
const URGENCY: Record<ThreadListStatus, number> = {
  "needs-attention": 0, "proposed-commit": 1, done: 2, draft: 2.5, stopped: 3, waiting: 4, working: 5, settled: 6, archived: 7,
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
  app: AppThreadView | null;
}

type Item = { kind: "thread"; hit: Hit } | { kind: "draft"; draft: AppNewThreadDraft };

/** What the same-device app said, or why it could not. */
interface AppFacts {
  threads: ReadonlyMap<string, AppThreadView>;
  drafts: readonly AppNewThreadDraft[];
  failure: string | null;
}

function plain(body: string, status = 200) {
  return new Response(`${body.trimEnd()}\n`, { status, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function age(now: number, at: number) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function ago(now: number, at: number) {
  const elapsed = age(now, at);
  return elapsed === "now" ? "just now" : `${elapsed} ago`;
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

function indented(text: string, indent: string) {
  return text.split("\n").map(line => `${indent}${line}`);
}

function priorityLabel(priority: AppThreadView["priority"] | undefined) {
  return priority && priority !== "main" ? ` (${priority})` : "";
}

/** Like the sidebar's attached-file count: everything but images. */
function fileCount(attachments: readonly AppViewAttachment[]) {
  return attachments.filter(attachment => attachment.kind !== "image").length;
}

function attachmentLine(attachment: AppViewAttachment, indent: string) {
  const size = attachment.bytes !== null ? ` ${attachment.bytes} bytes` : "";
  const what = attachment.kind === "projectFile" ? `project file ${attachment.path}`
    : attachment.kind === "file" ? `file ${JSON.stringify(attachment.name)}${attachment.mediaType ? ` ${attachment.mediaType}` : ""}${size}`
      : `image${attachment.mediaType ? ` ${attachment.mediaType}` : ""}`;
  return `${indent}attachment ${attachment.id}: ${what}`;
}

function attachmentLines(attachments: readonly AppViewAttachment[], holderId: string, indent: string) {
  if (!attachments.length) return [];
  const fetchable = attachments.some(attachment => attachment.kind !== "projectFile");
  return [
    ...attachments.map(attachment => attachmentLine(attachment, indent)),
    ...fetchable ? [`${indent}(read one: wb thread attachment --thread ${holderId} --attachment <id>)`] : [],
  ];
}

/** A blocking questionnaire's draft keeps no questions, so the app shows it only while that questionnaire is still pending. */
function visibleAnswers(app: AppThreadView | null, pendingKeys: ReadonlySet<string>) {
  return (app?.answers ?? []).filter(answer => answer.questions !== null || pendingKeys.has(answer.requestKey));
}

function rowPendingKeys(located: LocatedThreadSummary | null): ReadonlySet<string> {
  const row = located?.summary.row;
  return new Set(row && "pendingQuestionnaire" in row && row.pendingQuestionnaire ? [row.pendingQuestionnaire.requestKey] : []);
}

function snoozeLine(snooze: ThreadSnooze) {
  if (snooze.targets.length) {
    return `Snoozed until these finish: ${snooze.targets.map(target => `${JSON.stringify(target.title)} ${target.threadId}`).join(", ")}`;
  }
  if (snooze.basis.questionnaireKey) return `Snoozed until questionnaire ${snooze.basis.questionnaireKey} is answered or withdrawn`;
  return "Snoozed until it leaves its current state";
}

export default class WorkbenchThreadFinderController {
  constructor(private readonly ports: WorkbenchThreadFinderPorts) {}

  async list(body: object, signal: AbortSignal) {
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
    catch (error) { return plain(message(error), 400); }
    const query = input.query ?? "";
    const has = input.has ?? [];
    const priorities = input.priorities ?? [];
    const searchesThreads = statuses.some(status => status !== "draft");
    // The search index holds threads, not unsent drafts, so ranked results never include drafts.
    const listsDrafts = !query && statuses.includes("draft") && has.every(wanted => wanted === "drafts");
    const keep = (hit: Hit) => hit.status !== null && statuses.includes(hit.status) && this.matchesHas(hit, has)
      && (!priorities.length || priorities.includes(hit.app?.priority ?? "main"));
    let appFailure: string | null = null;
    const withApp = async (hits: Hit[], drafts: boolean) => {
      const facts = await this.app(hits.map(hit => hit.result.threadId), drafts, signal);
      appFailure ??= facts.failure;
      return { hits: hits.map(hit => ({ ...hit, app: facts.threads.get(hit.result.threadId) ?? null })), drafts: facts.drafts };
    };

    const page: Item[] = [];
    let next: number | null = null;
    let corrections: WorkbenchSearchResponse["corrections"];
    let truncated = false;
    if (query) {
      // Ranked hits page through the search owner; the cursor is the next search offset to read.
      let cursor = offset;
      while (searchesThreads) {
        const response = await this.ports.search({ projectId: me.projectId, query, kinds: ["thread"], threads: filter, offset: cursor, limit: SEARCH_PAGE });
        corrections ??= response.corrections;
        const { hits } = await withApp(await this.hits(response.results), false);
        for (const [index, hit] of hits.entries()) {
          if (page.length === limit) { next = cursor + index; break; }
          if (keep(hit)) page.push({ kind: "thread", hit });
        }
        if (next !== null) break;
        cursor += hits.length;
        if (!response.more || !hits.length) break;
      }
    } else {
      const found: Hit[] = [];
      for (let cursor = 0; searchesThreads; cursor += SEARCH_PAGE) {
        const response = await this.ports.search({ projectId: me.projectId, query: "", kinds: ["thread"], threads: filter, offset: cursor, limit: SEARCH_PAGE });
        found.push(...(await this.hits(response.results)).filter(hit => hit.status !== null && statuses.includes(hit.status)));
        if (!response.more) break;
        if (cursor + SEARCH_PAGE >= UNRANKED_LIMIT) { truncated = true; break; }
      }
      const { hits, drafts } = await withApp(found, listsDrafts);
      const all: Item[] = [
        ...hits.filter(keep).map(hit => ({ kind: "thread" as const, hit })),
        ...drafts.filter(draft => this.keepDraft(draft, filter, priorities)).map(draft => ({ kind: "draft" as const, draft })),
      ];
      all.sort((left, right) => this.urgency(left) - this.urgency(right) || this.recency(right) - this.recency(left));
      page.push(...all.slice(offset, offset + limit));
      if (all.length > offset + limit) next = offset + limit;
    }

    const now = this.ports.now();
    const lines = [
      ...appFailure ? [`App view unavailable (snoozes, pins, drafts): ${appFailure}`] : [],
      ...corrections?.length ? [`Searched ${corrections.map(({ from, to }) => `"${from}" as "${to}"`).join(", ")}.`] : [],
      ...truncated ? [`Only the ${UNRANKED_LIMIT} most recent matches were ranked; narrow with --project, --since or --query.`] : [],
      ...page.flatMap(item => item.kind === "thread" ? this.renderRow(item.hit, me.threadId, now) : this.draftRow(item.draft, now)),
      ...page.length ? [] : ["No threads match."],
      ...next !== null ? [`More: wb thread list ... --cursor ${encodeCursor(next)}`] : [],
    ];
    return plain(lines.join("\n"));
  }

  async show(body: object, signal: AbortSignal) {
    const parsed = ThreadShowRequestSchema.safeParse(body);
    if (!parsed.success) return plain(`Invalid thread show.\n${parsed.error.issues.map(issue => issue.message).join("\n")}`, 400);
    const me = await this.ports.resolveCaller(parsed.data.callerThreadId, parsed.data.cwd);
    const now = this.ports.now();
    const located = await Promise.all(parsed.data.threadIds.map(async threadId => ({ threadId, located: await this.ports.readSummary(threadId) })));
    const facts = await this.app(located.flatMap(item => item.located ? [item.located.summary.row.threadId] : []),
      located.some(item => !item.located), signal);
    const sections = await Promise.all(located.map(async ({ threadId, located }) => {
      if (!located) {
        const draft = facts.drafts.find(item => item.draftId === threadId);
        return draft ? this.renderDraft(draft, now) : [`thread ${threadId}: not found on this daemon (thread_summary reaches other daemons)`];
      }
      const row = located.summary.row;
      const entry = await this.ports.readEntry(located.projectId, row.threadId);
      const runtime = entry ? await this.ports.readRuntime(entry) : null;
      return this.renderShow(located, entry, runtime, facts.threads.get(row.threadId) ?? null, me.threadId, now);
    }));
    return plain([
      ...facts.failure ? [`App view unavailable (snooze, folder, drafts): ${facts.failure}`] : [],
      ...sections.map(section => section.join("\n")),
    ].join("\n\n"));
  }

  async attachment(body: object, signal: AbortSignal) {
    const parsed = ThreadAttachmentRequestSchema.safeParse(body);
    if (!parsed.success) return plain(`Invalid thread attachment.\n${parsed.error.issues.map(issue => issue.message).join("\n")}`, 400);
    const me = await this.ports.resolveCaller(parsed.data.callerThreadId, parsed.data.cwd);
    try {
      const copied = await this.ports.fetchAttachment({
        threadId: parsed.data.threadId, attachmentId: parsed.data.attachmentId, callerThreadId: me.threadId,
      }, signal);
      return plain(`Copied ${copied.name} to ${copied.path}`);
    } catch (error) {
      return plain(message(error), 400);
    }
  }

  /** One read for every listed thread; an app that cannot answer leaves the threads plain and says why once. */
  private async app(threadIds: readonly string[], newThreadDrafts: boolean, signal: AbortSignal): Promise<AppFacts> {
    const ids = threadIds.flatMap(threadId => {
      const parsed = WorkbenchThreadIdSchema.safeParse(threadId);
      return parsed.success ? [parsed.data] : [];
    });
    if (!ids.length && !newThreadDrafts) return { threads: new Map(), drafts: [], failure: null };
    try {
      const view = await this.ports.readAppView({ threadIds: ids, newThreadDrafts }, signal);
      return { threads: new Map(view.threads.map(thread => [thread.threadId as string, thread])), drafts: view.newThreadDrafts, failure: null };
    } catch (error) {
      return { threads: new Map(), drafts: [], failure: message(error) };
    }
  }

  private async hits(results: readonly WorkbenchSearchResult[]): Promise<Hit[]> {
    const threads = results.filter((result): result is Hit["result"] => result.kind === "thread");
    return await Promise.all(threads.map(async result => {
      const located = await this.ports.readSummary(result.threadId).catch(() => null);
      const row = located?.summary.row ?? null;
      if (!row) return { result, located: null, status: null, described: null, app: null };
      const described = describeThreadStatus(row, located!.summary.facts, threadAttentionLabel(row));
      const status: ThreadListStatus = row.entryKind === "thread" && row.metadata.archived ? "archived"
        : row.lifecycle.settled ? "settled" : STATUS_OF[described.kind];
      return { result, located, status, described, app: null };
    }));
  }

  private matchesHas(hit: Hit, has: readonly typeof THREAD_LIST_HAS[number][]) {
    if (!has.length) return true;
    if (!hit.located) return false;
    const row = hit.located.summary.row;
    const counts = threadRowCounts(row, hit.located.summary.facts);
    return has.every(wanted => {
      if (wanted === "drafts") return Boolean(hit.app?.drafts.length || visibleAnswers(hit.app, rowPendingKeys(hit.located)).length);
      if (wanted === "approvals") return this.ports.pendingApprovals(row.threadId).length > 0;
      if (wanted === "task-slices") return (hit.located!.summary.facts.pendingTaskSliceCount ?? 0) > 0;
      if (wanted === "questionnaires") return counts.questionnaires > 0 || Boolean("pendingQuestionnaire" in row && row.pendingQuestionnaire);
      return counts[HAS_COUNT[wanted]!] > 0;
    });
  }

  private keepDraft(draft: AppNewThreadDraft, filter: WorkbenchSearchThreadFilter, priorities: readonly string[]) {
    return (!filter.projectIds || filter.projectIds.includes(draft.projectId))
      && (filter.activeSince === undefined || draft.updatedAt >= filter.activeSince)
      && (filter.activeUntil === undefined || draft.updatedAt <= filter.activeUntil)
      && (!priorities.length || priorities.includes(draft.priority));
  }

  /** Snoozed attention waits behind everything awake. */
  private urgency(item: Item) {
    if (item.kind === "draft") return URGENCY.draft;
    const { hit } = item;
    if (hit.status === null) return Number.MAX_SAFE_INTEGER;
    return hit.status === "needs-attention" && hit.app?.priority === "snoozed" ? URGENCY.working + 0.5 : URGENCY[hit.status];
  }

  private recency(item: Item) {
    return item.kind === "draft" ? item.draft.updatedAt : item.hit.result.score ?? 0;
  }

  private statusLabel(hit: Pick<Hit, "status" | "described">, now: number) {
    if (!hit.described) return "State unavailable";
    if (hit.status === "archived") return "Archived";
    if (hit.status === "settled") return "Settled";
    const { kind, attention, resumeAt } = hit.described;
    if (kind === "resumes" || kind === "returns") return `${THREAD_STATUS_LABELS[kind]} in ${age(resumeAt!, now)}`;
    return attention ? `${THREAD_STATUS_LABELS[kind]}: ${attention}` : THREAD_STATUS_LABELS[kind];
  }

  private describeRow(located: LocatedThreadSummary | null, threadId: string, title: string, projectId: string, activityAt: number,
    hit: Pick<Hit, "status" | "described" | "app">, me: string, now: number) {
    const project = this.ports.projectName(projectId) ?? projectId;
    const lead = `${this.statusLabel(hit, now)}${priorityLabel(hit.app?.priority)}  ${age(now, activityAt)}  ${threadId}  ${JSON.stringify(title)}  (${project})${threadId === me ? " (you)" : ""}`;
    const row = located?.summary.row;
    const counts = row ? threadRowCounts(row, located!.summary.facts) : null;
    const newest = hit.app?.drafts[0];
    const answers = visibleAnswers(hit.app, rowPendingKeys(located)).length;
    const details = [
      ...newest ? [threadRowCountLabel("draft", 1), ...fileCount(newest.attachments) ? [threadRowCountLabel("draftFiles", fileCount(newest.attachments))] : []] : [],
      ...answers ? [`${answers} half-filled ${answers === 1 ? "questionnaire" : "questionnaires"}`] : [],
      ...counts ? (Object.entries(counts) as [ThreadRowCountId, number][]).flatMap(([id, count]) => count ? [threadRowCountLabel(id, count)] : []) : [],
    ];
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

  private draftLead(draft: AppNewThreadDraft, now: number) {
    const project = this.ports.projectName(draft.projectId) ?? draft.projectId;
    const firstLine = draft.prompt.trim().split("\n")[0]?.slice(0, 80) ?? "";
    return `Unsent new thread${priorityLabel(draft.priority)}  ${age(now, draft.updatedAt)}  draft ${draft.draftId}  ${JSON.stringify(firstLine)}  (${project})`;
  }

  private draftRow(draft: AppNewThreadDraft, now: number) {
    const files = fileCount(draft.attachments);
    return [this.draftLead(draft, now), ...files ? [`  ${threadRowCountLabel("draftFiles", files)}`] : []];
  }

  private renderDraft(draft: AppNewThreadDraft, now: number) {
    return [
      this.draftLead(draft, now),
      `Runs as: ${draft.runner}`,
      ...draft.folder ? [`Folder: ${draft.folder}`] : [],
      "Prompt:",
      ...indented(createComposerReferenceMessage(draft.references, draft.prompt), "  "),
      ...draft.truncated ? ["  (cut short; the app holds the rest)"] : [],
      ...attachmentLines(draft.attachments, draft.draftId, "  "),
    ];
  }

  private composerDraftLines(draft: AppViewComposerDraft, threadId: string, now: number) {
    return [
      `Unsent draft (updated ${ago(now, draft.updatedAt)}):`,
      ...indented(createComposerReferenceMessage(draft.references, draft.text), "  "),
      ...draft.truncated ? ["  (cut short; the app holds the rest)"] : [],
      ...attachmentLines(draft.attachments, threadId, "  "),
    ];
  }

  private answerDraftLines(answer: AppViewAnswerDraft, pendingKeys: ReadonlySet<string>, threadId: string, now: number) {
    const asked = new Map((answer.questions ?? []).map(question => [question.id, question.question]));
    const ids = [...new Set([...Object.keys(answer.selected), ...Object.keys(answer.custom)])];
    return [
      `  request ${answer.requestKey}${pendingKeys.has(answer.requestKey) ? "" : " (no longer pending)"}, updated ${ago(now, answer.updatedAt)}:`,
      ...ids.flatMap(id => [
        `    ${id}${asked.has(id) ? `: ${asked.get(id)}` : ""}`,
        ...answer.selected[id]?.length ? [`      picked: ${answer.selected[id]!.join(", ")}`] : [],
        ...answer.custom[id]?.trim() ? [`      typed:`, ...indented(answer.custom[id]!, "        ")] : [],
      ]),
      ...attachmentLines(answer.attachments, threadId, "    "),
    ];
  }

  private renderShow(located: LocatedThreadSummary, entry: FullEntry | null, runtime: ThreadRuntime | null, app: AppThreadView | null,
    me: string, now: number) {
    const row = located.summary.row;
    const described = describeThreadStatus(row, located.summary.facts, threadAttentionLabel(row));
    const status: ThreadListStatus = row.entryKind === "thread" && row.metadata.archived ? "archived"
      : row.lifecycle.settled ? "settled" : STATUS_OF[described.kind];
    const lines = this.describeRow(located, row.threadId, row.title, located.projectId, row.activityAt, { status, described, app }, me, now);
    const section = (title: string, body: string[]) => body.length ? [`${title}:`, ...body] : [];
    if (app?.snooze) lines.push(snoozeLine(app.snooze));
    if (app?.folder) lines.push(`Folder: ${app.folder}`);
    const pending = entry && "pendingQuestionnaire" in entry ? entry.pendingQuestionnaire ?? null : null;
    lines.push(...section("Waiting on questionnaire", pending ? [`  request ${pending.requestKey}: ${pending.request.title}`, ...questionLines(pending.request, "    ")] : []));
    lines.push(...section("Background questionnaires", (runtime?.backgroundQuestionnaires ?? []).flatMap(asked => [
      `  #${asked.id} request ${asked.requestKey}: ${asked.request.title}${asked.waiting ? " (agent waiting)" : ""}`, ...questionLines(asked.request, "    "),
    ])));
    const pendingKeys = new Set([
      ...rowPendingKeys(located), ...pending ? [pending.requestKey] : [], ...(runtime?.backgroundQuestionnaires ?? []).map(asked => asked.requestKey),
    ]);
    lines.push(...section("Draft answers", visibleAnswers(app, pendingKeys).flatMap(answer => this.answerDraftLines(answer, pendingKeys, row.threadId, now))));
    for (const draft of app?.drafts ?? []) lines.push(...this.composerDraftLines(draft, row.threadId, now));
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
      `  ${subscription.server}/${subscription.event} up to ${subscription.maxPerHour}/h${subscription.paused ? ", paused by the user" : ""}`)));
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
