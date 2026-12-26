/*
 * Exports:
 * - WorkbenchThreadStateCommandPorts: caller, workflow, stored settings, process document, turn transcript, title, status, agent
 *   name, identity guidance, open background questionnaire and scratch folder ports.
 * - WorkbenchThreadAgentName: who names the caller (itself: top-level threads and task slice runs; else its parent) and its
 *   agent name, null until a self-naming thread names itself.
 * - readThreadAgentName: a thread entry's naming role and name.
 * - default WorkbenchThreadStateCommandController: answer one thread_state call: file its proofs, refuse it while an unnamed
 *   self-naming thread passes no names, a named one passes other names without its exact currentName, any new name breaks the
 *   chosen-name rule, or a titleless one passes
 *   no title, refuse its mode or status
 *   (also while background questionnaires are open, except re-entering the current mode) without applying anything else, or
 *   name or rename it (rendering identity guidance only when it assigns a new name), list process documents (naming any the
 *   new list drops), replace tool guards, retitle,
 *   set status and back documents up on a mode switch; every answer reports the full state, open asks included.
 */
import { logProcess } from "workbench-shared/process/process-log";
import {
  formatProofOfWorkReport, mergeProofs, ProofOfWorkSchema, proofFamily, reconcileProofOfWork,
  type ProofOfWork, type ProofState,
} from "workbench-shared/workbench/thread/proof-of-work";
import {
  describeCompactionRecovery, effectiveWorkflowMode, evaluateThreadStateTransition, gatedProofWindows, MODE_AFTER, readFiledProofs,
  type ThreadState, type WorkflowLedgerEntry, type WorkflowMode,
} from "workbench-shared/workbench/thread/workflow-modes";
import { AGENT_NAME_CLASH_RULE, AGENT_NAME_ERROR, isChoosableAgentName } from "workbench-shared/workbench/thread/agent-name";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { WorkbenchThreadStateRequestSchema } from "../lib/workbench/commands/thread-state-command-definition";
import type { WorkbenchThreadWorkflow } from "../thread/WorkbenchThreadWorkflowReader";
import type { WorkbenchThreadAgentNameClaim } from "../database/thread-state/WorkbenchThreadAgentNameStore";

interface WorkbenchThreadStateCaller { cwd: string; threadId: string }

export interface WorkbenchThreadAgentName { namedBy: "self" | "parent"; name: string | null }

/** A thread's naming role from its entry; a task slice's run names itself, its Workbench-given provisional name being no name yet. */
type AgentNamedEntry = { entryKind: "thread"; name?: string | undefined } | { entryKind: "subagent"; name: string } | { entryKind: "draft" };

export function readThreadAgentName(entry: AgentNamedEntry | null, runsTaskSlice: boolean): WorkbenchThreadAgentName {
  if (entry?.entryKind === "subagent") {
    return runsTaskSlice
      ? { namedBy: "self", name: isChoosableAgentName(entry.name) ? entry.name : null }
      : { namedBy: "parent", name: entry.name };
  }
  return { namedBy: "self", name: entry?.entryKind === "thread" ? entry.name ?? null : null };
}

const sameName = (left: string, right: string) => left.toLocaleLowerCase() === right.toLocaleLowerCase();

/** Why the call's naming cannot apply; empty when it can. */
function namingRefusals(agent: WorkbenchThreadAgentName, { names, currentName }: Pick<ThreadState, "names" | "currentName">) {
  if (agent.namedBy === "parent") return names || currentName ? ["Subagents are named by their parent; leave out names and currentName."] : [];
  // Names Workbench gives (an adopted "Little Joe") may hold spaces; names an agent picks may not.
  const unchoosable = names?.filter(name => !isChoosableAgentName(name) && !(agent.name && sameName(name, agent.name))) ?? [];
  if (unchoosable.length) return [`${AGENT_NAME_ERROR} Not allowed: ${unchoosable.map(name => JSON.stringify(name)).join(", ")}.`];
  if (agent.name === null) {
    if (currentName) return ["You have no name to rename yet; leave out currentName."];
    return names ? [] : [
      `Name yourself first: pass names, at least 10 candidates; the first not ${AGENT_NAME_CLASH_RULE} becomes your name.`,
    ];
  }
  if (currentName) {
    if (!names) return ["currentName renames only together with names."];
    return sameName(currentName, agent.name) ? [] : [`Your name is ${agent.name}; currentName must match it to rename.`];
  }
  return names && !names.some(name => sameName(name, agent.name!))
    ? [`Your name is ${agent.name}; leave out names, include it, or rename by also passing currentName ${JSON.stringify(agent.name)}.`] : [];
}

/** Why a titleless top-level thread cannot apply a call without supplying one; empty otherwise. */
function titleRefusal(agent: WorkbenchThreadAgentName, currentTitle: string, suppliedTitle: string | undefined) {
  return agent.namedBy === "self" && !currentTitle && !suppliedTitle
    ? ["Set your task title first: pass title while none is set."] : [];
}

function claimFailure(claim: WorkbenchThreadAgentNameClaim) {
  switch (claim.kind) {
    case "named": case "kept": return null;
    case "taken": return `Names: every candidate is ${AGENT_NAME_CLASH_RULE}; pass at least 10 others.`;
    case "locked": return `Names: your name is ${claim.name}; pass it as currentName to rename.`;
    case "subagent": return "Names: subagents are named by their parent.";
    case "missing": return "Names: this thread has no stored state yet; retry.";
  }
}

export interface WorkbenchThreadStateCommandPorts {
  resolveCaller(caller: WorkbenchThreadStateCaller, signal: AbortSignal): Promise<{ threadId: string }>;
  /** The thread's workflow before this call; its ledger never holds the call being answered. */
  readWorkflow(threadId: string): Promise<WorkbenchThreadWorkflow>;
  /** Replaces the stored lists the call named, once it applied. */
  writeSettings(threadId: string, change: Pick<ThreadState, "guards" | "processDocuments">): Promise<void>;
  /** Throws the owner's explanation when a path cannot stay out of commits; hides the rest and unhides what the list dropped. */
  admitProcessDocuments(caller: WorkbenchThreadStateCaller, paths: readonly string[]): Promise<void>;
  /** The backup commits written; empty when nothing changed. */
  backupProcessDocuments(caller: WorkbenchThreadStateCaller, paths: readonly string[]): Promise<readonly string[]>;
  /** The latest turn's items in transcript order; it may already hold the call being answered. */
  readTurnItems(threadId: string, signal: AbortSignal): Promise<readonly ThreadItem[]>;
  readTitle(caller: { cwd: string; threadId: string }): Promise<string>;
  /** Throws the owner's explanation when the guarded title does not match. */
  setTitle(caller: { cwd: string; threadId: string }, title: string, currentTitle: string | undefined): Promise<void>;
  readStatus(threadId: string): Promise<string>;
  /** A subagent's name comes from its parent; a top-level thread's is null until it names itself. */
  readAgentName(threadId: string): Promise<WorkbenchThreadAgentName>;
  /** `currentName` renames; the store refuses it when it no longer matches. */
  claimAgentName(threadId: string, candidates: readonly string[], currentName: string | null): Promise<WorkbenchThreadAgentNameClaim>;
  /** The agent identity guidance from Library instructions, with its `{name}` slot filled. */
  renderAgentIdentity(caller: WorkbenchThreadStateCaller, name: string): Promise<string>;
  setStatus(caller: { cwd: string; threadId: string }, status: "completed" | "blocked"): Promise<void>;
  /** The thread's open background questionnaires, listed for the agent. */
  readOpenBackgroundQuestionnaires(threadId: string): Promise<readonly WorkbenchBackgroundQuestionnaire[]>;
  /** The thread's scratch folder, created when missing. */
  readScratch(threadId: string): Promise<string>;
}

const TEXT_HEADERS = { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" };

function text(body: string, status = 200) {
  return new Response(`${body.trimEnd()}\n`, { headers: TEXT_HEADERS, status });
}

const MESSAGE_FIRST = {
  user: "show the user your plan, or what approved work you are resuming, first",
  parent: "brief your parent, or tell it what approved work you are resuming, first",
} as const;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** The message a mode's `after` precondition asks for; null when it has none. */
function messageNeed(mode: WorkflowMode | null) {
  return mode?.after ? MODE_AFTER[mode.after] : null;
}

/** A list replaces the previous one, so a document left out is unlisted; naming it keeps that from passing unnoticed. */
function droppedDocuments(previous: readonly string[], next: readonly string[]) {
  const comparable = (entry: string) => entry.replaceAll("\\", "/");
  const kept = new Set(next.map(comparable));
  return previous.filter(entry => !kept.has(comparable(entry)));
}

/** Null when the call files no proof ids; empty buckets file nothing. */
function proofOf({ proofs, notApplicable }: ThreadState) {
  if (!Object.keys(proofs ?? {}).length && !notApplicable?.length) return null;
  return ProofOfWorkSchema.safeParse({ ...proofs ? { proofs } : {}, ...notApplicable ? { notApplicable } : {} });
}

export default class WorkbenchThreadStateCommandController {
  constructor(private readonly ports: WorkbenchThreadStateCommandPorts) {}

  async execute(body: object, signal: AbortSignal) {
    const parsed = WorkbenchThreadStateRequestSchema.safeParse(body);
    if (!parsed.success) return text(`Invalid thread state.\n${this.issues(parsed.error.issues)}`, 400);
    const { state, ...callerInput } = parsed.data;
    const filed = proofOf(state);
    if (filed && !filed.success) return text(`Invalid proofs.\n${this.issues(filed.error.issues)}`, 400);
    const proof = filed?.data ?? null;
    const { threadId } = await this.ports.resolveCaller(callerInput, signal);
    const caller = { cwd: callerInput.cwd, threadId };
    const [workflow, items, openAsks, agent, currentTitle] = await Promise.all([
      this.ports.readWorkflow(threadId), this.ports.readTurnItems(threadId, signal), this.ports.readOpenBackgroundQuestionnaires(threadId),
      this.ports.readAgentName(threadId), this.ports.readTitle(caller),
    ]);
    signal.throwIfAborted();
    const { checklists, modes } = workflow.overlays;

    const unknown = proof ? reconcileProofOfWork(mergeProofs([proof]), checklists).unknownItems : [];
    const ledger: WorkflowLedgerEntry[] = proof ? [...workflow.ledger, { kind: "proof", proof }] : workflow.ledger;
    const transition = evaluateThreadStateTransition(ledger, modes, checklists, state);
    const message = transition.needsMessage ? messageNeed(transition.target) : null;
    if (transition.undeclared.length) {
      logProcess({ source: "THREAD", subject: `mode ${state.mode}`, status: "invalid", detail: `requires undeclared checklists: ${transition.undeclared.join(", ")}` });
    }
    const refusals = [
      ...namingRefusals(agent, state),
      ...titleRefusal(agent, currentTitle, state.title),
      ...unknown.length ? [`Unknown checklist ids: ${unknown.join(", ")}.`] : [],
      ...transition.unknown ? [`Unknown mode "${state.mode}"; declared: ${modes.map(mode => mode.name).join(", ")}.`] : [],
      ...transition.unresolved.length ? [
        `${transition.target!.name} needs checklists filed${transition.target!.resetOn.length ? ` since you last entered ${transition.target!.resetOn.join(" or ")}` : ""}; still unresolved:`,
        ...transition.unresolved.map(({ checklist, ids }) => `- ${checklist}: ${ids.join(", ")}`),
      ] : [],
      ...transition.needsFrom.length
        ? [`${transition.target!.name} is entered only from ${transition.needsFrom.join(" or ")}; current mode: ${transition.current ?? "none"}.`]
        : [],
      ...message && !transition.needsFrom.length
        ? [`${transition.target!.name} needs ${message.label} since you entered ${transition.current ?? "the current mode"}: ${MESSAGE_FIRST[message.audience]}.`]
        : [],
      ...transition.needsStatus ? [`${transition.target!.name} is entered together with status: "${transition.needsStatus}".`] : [],
      ...transition.needsMode.length ? [`Status completed needs mode ${transition.needsMode.join(" or ")} after this call.`] : [],
      ...transition.needsRecovery
        ? [`Context was compacted; ${transition.target!.name} needs ${describeCompactionRecovery(transition.needsRecovery)} first.`]
        : [],
    ];

    let failure: string | null = null;
    let assignedName: string | null = null;
    // Naming applies first, so a call whose candidates are all taken applies nothing else.
    if (!refusals.length && state.names && agent.namedBy === "self" && (agent.name === null || state.currentName)) {
      const claim = await this.ports.claimAgentName(threadId, state.names, state.currentName ?? null);
      failure = claimFailure(claim);
      if (claim.kind === "named") assignedName = claim.name;
    }
    if (!refusals.length && !failure && state.processDocuments) {
      try { await this.ports.admitProcessDocuments(callerInput, state.processDocuments); }
      catch (error) { failure = `Process documents: ${errorMessage(error)}`; }
    }
    if (!refusals.length && !failure && state.title) {
      try { await this.ports.setTitle(caller, state.title, state.currentTitle); }
      catch (error) { failure = `Title: ${errorMessage(error)}`; }
    }
    const applied = !refusals.length && !failure;
    if (applied && (state.processDocuments || state.guards)) {
      await this.ports.writeSettings(threadId, {
        ...state.processDocuments ? { processDocuments: state.processDocuments } : {},
        ...state.guards ? { guards: state.guards } : {},
      });
    }
    if (applied && state.status) await this.ports.setStatus(caller, state.status);
    const documents = applied && state.processDocuments ? state.processDocuments : workflow.processDocuments;
    const removed = applied && state.processDocuments ? droppedDocuments(workflow.processDocuments, state.processDocuments) : [];
    const guards = applied && state.guards ? state.guards : workflow.guards;
    const backup = applied && state.mode ? await this.backup(callerInput, documents) : null;

    const entered = applied && state.mode ? state.mode : workflow.mode;
    const effective = applied && state.mode ? state.mode : effectiveWorkflowMode(workflow.ledger, modes)?.name ?? null;
    const mode = effective ?? entered;
    const shownMode = entered && effective && entered.toLowerCase() === effective.toLowerCase()
      ? entered
      : `${entered ?? "none"}${effective ? `, so ${effective}'s rules apply` : ""}`;
    const [title, status, scratch, identity] = await Promise.all([
      state.title ? this.ports.readTitle(caller) : Promise.resolve(currentTitle), this.ports.readStatus(threadId),
      // The call may already have applied; a missing folder must not turn its report into a failure.
      this.ports.readScratch(threadId).catch((error: unknown) => `unavailable (${errorMessage(error)})`),
      assignedName === null ? Promise.resolve(null) : this.ports.renderAgentIdentity(caller, assignedName),
    ]);
    const report = [
      applied
        ? (state.mode ? `Entered ${state.mode}.` : "Applied.")
        : `Not applied${proof ? "; proofs filed" : ""}:\n${failure ?? refusals.join("\n")}`,
      ...identity === null ? [] : [identity],
      `Mode: ${shownMode}. Status: ${status}${applied && state.status ? ` (${state.status} applies when the turn ends)` : ""}. Title: ${title || "none"}.`,
      `Process documents: ${documents.length ? documents.join(", ") : "none"}.`,
      `Scratch: ${scratch}.`,
      ...removed.length ? [`Removed from process documents, so no longer hidden from commits: ${removed.join(", ")}.`] : [],
      ...guards.length ? ["Tool guards:", ...guards.map(guard => `- ${guard.tools.join(", ")}: ${guard.command}`)] : [],
      ...openAsks.length
        ? ["Open asks:", ...openAsks.map(({ id, request }) => `- ${id}: ${request.title}`)]
        : [],
      ...backup ? [backup] : [],
      ...proof ? [this.proofReport(proof, items, ledger, workflow)] : [],
      ...this.owed(applied && state.mode ? [...ledger, { kind: "mode", mode: state.mode }] : ledger, workflow, mode),
    ];
    return text(report.join("\n"), applied ? 200 : 400);
  }

  /** Backups are a safety net: a failure is reported and never holds up the mode switch that already applied. */
  private async backup(caller: WorkbenchThreadStateCaller, documents: readonly string[]) {
    if (!documents.length) return null;
    try {
      const commits = await this.ports.backupProcessDocuments(caller, documents);
      return commits.length ? "Process documents backed up." : null;
    } catch (error) {
      return `Process document backup failed: ${errorMessage(error)}`;
    }
  }

  private issues(issues: readonly { message: string; path: readonly PropertyKey[] }[]) {
    return issues.slice(0, 5).map(({ message, path }) => `${path.map(String).join(".") || "input"}: ${message}`).join("\n");
  }

  /** Gated checklists report over their modes' windows; others over the current turn, as filed so far. */
  private proofReport(proof: ProofOfWork, items: readonly ThreadItem[], ledger: readonly WorkflowLedgerEntry[], workflow: WorkbenchThreadWorkflow) {
    const { checklists, modes } = workflow.overlays;
    const filed = items.flatMap(item => { const submission = readFiledProofs(item); return submission ? [submission] : []; });
    const turn = mergeProofs([...filed, proof]);
    const touched = new Set([...turn.keys()].map(proofFamily));
    const windows = gatedProofWindows(ledger, modes);
    const proofs = new Map<string, ProofState>([...turn].filter(([id]) => !windows.has(proofFamily(id))));
    for (const [family, window] of windows) {
      if (!touched.has(family)) continue;
      for (const [id, state] of mergeProofs(window)) if (proofFamily(id) === family) proofs.set(id, state);
    }
    return formatProofOfWorkReport(reconcileProofOfWork(proofs, checklists), checklists).trimEnd();
  }

  /** What every other gated mode still needs from here, so the agent can file it or route through its sources first. */
  private owed(ledger: readonly WorkflowLedgerEntry[], workflow: WorkbenchThreadWorkflow, mode: string | null) {
    const { checklists, modes } = workflow.overlays;
    return modes.flatMap((candidate) => {
      if ((!candidate.proofs.length && !candidate.from.length && !candidate.after) || candidate.name.toLowerCase() === mode?.toLowerCase()) return [];
      const { current, needsFrom, needsMessage, needsRecovery, unresolved } = evaluateThreadStateTransition(
        ledger, modes, checklists, { mode: candidate.name, status: candidate.status ?? undefined },
      );
      const message = needsMessage ? messageNeed(candidate) : null;
      const needs = [
        ...needsFrom.length ? [`entering from ${needsFrom.join(" or ")}`] : [],
        ...message && !needsFrom.length ? [`${message.label} since entering ${current ?? "the current mode"}`] : [],
        ...unresolved.map(({ checklist, ids }) => `${checklist} (${ids.join(", ")})`),
        ...needsRecovery ? [`after compaction, ${describeCompactionRecovery(needsRecovery)}`] : [],
      ];
      return needs.length ? [`${candidate.name} needs: ${needs.join("; ")}.`] : [];
    });
  }
}
