/*
 * Exports:
 * - default WorkbenchTranscriptCommandController: answer `wb transcript` with one history query in the items view per
 *   request, one bounded timeline analysis of one thread or one of its context windows, or one thread's delivered instructions with their token breakdown and what its
 *   provider recorded sending, reading what Thread Recall reaches for named threads and the
 *   caller's own thread otherwise, widened only by an explicit scope to its subagents or project; a failed provider
 *   recovery warns and still reads stored history.
 */
import { z } from "workbench-shared/schema";
import { describeErrorCauseChain } from "workbench-shared/process/error-cause-chain";
import { logProcess } from "workbench-shared/process/process-log";
import {
  HistoryCommandQuerySchema,
  HistoryQueryError,
  HistoryQuerySchema,
  type HistoryPage,
  type HistoryQuery,
  type HistoryScope,
} from "../database/history/history-query-contract";
import type { ThreadTimelineFacts } from "./thread-timeline";
import { analyseThreadTimeline, renderThreadTimeline } from "./thread-timeline";
import type { ServedToolSpec } from "../stats/WorkbenchToolCatalogueTokens";
import type { WorkbenchProviderSentPrompt } from "workbench-shared/workbench/provider/provider-thread";
import {
  analyseSentPrompt, countThreadInstructionTokens, renderThreadInstructions, type ThreadInstructionsFacts, type ThreadSentPromptRead,
} from "./thread-instructions";
import { renderTranscriptPage, transcriptPageOutput } from "./transcript-command-markdown";

interface Options {
  materializeTurn(threadId: string, turnId: string, signal: AbortSignal): Promise<void>;
  read(query: HistoryQuery): Promise<HistoryPage>;
  /** One bounded timeline read of a named thread; null when the thread is unknown. */
  readTimeline(threadId: string, range: { since: number | null; until: number | null; window: number | null }): Promise<ThreadTimelineFacts | null>;
  /** What a named thread's current session was given; null when it was never pinned. */
  readInstructions(threadId: string): Promise<ThreadInstructionsFacts | null>;
  /** What the thread's provider recorded sending as its current prefix; null when it keeps no record. */
  readSentPrompt?(threadId: string, signal: AbortSignal): Promise<WorkbenchProviderSentPrompt | null>;
  /** The wb tool specs the audience of that pinned input preloads; absent leaves tool specs out of the token breakdown. */
  readServedToolSpecs?(context: ThreadInstructionsFacts["context"]): Promise<readonly ServedToolSpec[]>;
  /** The caller's project; fails when its folder belongs to none. */
  resolveProjectId(cwd: string): Promise<string>;
  /** Fails for a thread Thread Recall would refuse. */
  requireThreadProject(threadId: string): Promise<void>;
  /** The managed caller's own Workbench thread id, then, when asked, its direct subagents whose transcripts this daemon stores. */
  readCallerThreads(callerThreadId: string, cwd: string, subagents: boolean): Promise<readonly string[]>;
}

export default class WorkbenchTranscriptCommandController {
  constructor(private readonly options: Options) {}

  /**
   * Only managed callers narrow, to their own thread unless `scope` widens: another daemon's caller names granted threads and a
   * person at a terminal reads everything. The resolved query must then hold every rule, including single-thread actions' one thread.
   */
  async #scoped(query: HistoryQuery, cwd: string, callerThreadId: string | null, allProjects: boolean, scope: HistoryScope | null): Promise<HistoryQuery> {
    let scoped = query;
    try {
      if (callerThreadId === null) {
        if (scope) throw new Error("--scope reaches from a managed thread; name --thread ids instead.");
      } else {
        for (const threadId of query.threads) await this.options.requireThreadProject(threadId);
        if (!query.threads.length && !query.project && !allProjects) {
          scoped = scope === "project" ? { ...query, project: await this.options.resolveProjectId(cwd) }
            : { ...query, threads: [...await this.options.readCallerThreads(callerThreadId, cwd, scope === "subagents")] };
        }
      }
    } catch (error) {
      throw new HistoryQueryError(error instanceof Error ? error.message : "This transcript is out of reach.");
    }
    const checked = HistoryQuerySchema.safeParse(scoped);
    if (!checked.success) throw new HistoryQueryError(checked.error.issues.map(issue => issue.message).join("\n"));
    return checked.data;
  }

  /** The provider's record is a second view of the same session: failing to read it never hides Workbench's own facts. */
  async #readSent(threadId: string, facts: ThreadInstructionsFacts, signal: AbortSignal): Promise<ThreadSentPromptRead> {
    const harness = facts.context.harness;
    if (!this.options.readSentPrompt) return { unavailable: `this daemon cannot read ${harness}'s sent prompt` };
    try {
      const sent = await this.options.readSentPrompt(threadId, signal);
      return sent ? { analysis: analyseSentPrompt(sent, facts.rebuilt) } : { unavailable: `${harness} kept no record of what it sent` };
    } catch (error) {
      if (signal.aborted) throw error;
      return { unavailable: describeErrorCauseChain(error, 500) };
    }
  }

  async execute(input: object, signal: AbortSignal) {
    const parsed = HistoryCommandQuerySchema.safeExtend({
      cwd: z.string().min(1).max(4096), callerThreadId: z.string().min(1).max(4096).nullable(),
    }).safeParse(input);
    if (!parsed.success) return new Response(parsed.error.issues.map(issue => issue.message).join("\n").slice(0, 2000), { status: 400 });
    const { cwd, callerThreadId, provider, allProjects, scope, ...query } = parsed.data;
    try {
      signal.throwIfAborted();
      const scoped = await this.#scoped(query, cwd, callerThreadId, allProjects, scope);
      signal.throwIfAborted();
      if (query.action === "instructions") {
        const threadId = scoped.threads[0]!;
        const facts = await this.options.readInstructions(threadId);
        signal.throwIfAborted();
        if (!facts) throw new HistoryQueryError(`Thread ${threadId} has no pinned instructions on this daemon yet.`);
        const toolSpecs = await this.options.readServedToolSpecs?.(facts.context) ?? null;
        signal.throwIfAborted();
        const tokens = countThreadInstructionTokens(facts.rebuilt, toolSpecs);
        const sent = await this.#readSent(threadId, facts, signal);
        const headers = { "Cache-Control": "no-store" };
        return query.json
          ? Response.json({ threadId, ...facts, tokens, sent }, { headers })
          : new Response(renderThreadInstructions(threadId, facts, tokens, sent, { text: query.text }), {
            headers: { ...headers, "Content-Type": "text/markdown; charset=utf-8" },
          });
      }
      if (query.action === "timeline") {
        const facts = await this.options.readTimeline(scoped.threads[0]!, { since: query.since, until: query.until, window: query.window });
        signal.throwIfAborted();
        if (!facts) throw new HistoryQueryError(`Unknown Workbench thread: ${scoped.threads[0]}`);
        const analysis = analyseThreadTimeline(facts);
        const headers = { "Cache-Control": "no-store" };
        return query.json
          ? Response.json(analysis, { headers })
          : new Response(renderThreadTimeline(analysis, { summary: query.summary }), {
            headers: { ...headers, "Content-Type": "text/markdown; charset=utf-8" },
          });
      }
      const warnings: string[] = [];
      if (provider) {
        if (scoped.threads.length !== 1) throw new HistoryQueryError("--provider requires exactly one thread and one --turn.");
        try {
          await this.options.materializeTurn(scoped.threads[0]!, query.turn!, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          warnings.push(`provider recovery failed; showing stored history: ${describeErrorCauseChain(error, 500)}`);
        }
        signal.throwIfAborted();
      }
      const page = await this.options.read(scoped);
      signal.throwIfAborted();
      const headers = { "Cache-Control": "no-store" };
      const written = { ...query, allProjects, scope };
      return query.json
        ? Response.json(transcriptPageOutput(written, page, warnings), { headers })
        : new Response(renderTranscriptPage(written, page, cwd, warnings), { headers: { ...headers, "Content-Type": "text/markdown; charset=utf-8" } });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (HistoryQueryError.is(error)) return new Response(`${error.message.slice(0, 2000)}\n`, { status: 400 });
      const detail = (error instanceof Error ? error.message : "non-error failure")
        .replace(/(["'`])[\s\S]*?\1/gu, "[value]")
        .replace(/\b[A-Za-z]:[\\/][^\r\n]*/gu, "[path]")
        .replace(/(^|\s)\/[^\r\n]*/gu, "$1[path]")
        .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, 500);
      logProcess({ source: "TRANSCRIPT", subject: `stored ${query.action} query`, status: "failed", error: detail });
      return new Response("Stored transcript query failed. The owning database/command logs contain the failure boundary.\n", { status: 500 });
    }
  }
}
