/*
 * Exports:
 * - ApprovalReviewState: what a reviewer judges about one request: the setting, the action, the code it reaches and the recent narrative.
 * - ApprovalReviewInput: that state, plus the thread's condensed instructions kept apart so reviewers can only grow more lenient from them.
 * - ApprovalReviewInstructionSources: a thread's delivered base and developer instructions and its activated skill bodies.
 * - ApprovalReviewContextPorts: history, project root and instruction readers.
 * - REVIEW_BUDGETS: o200k token budgets for code, narrative and instructions.
 * - default ApprovalReviewContext: build one request's reviewer input from the requesting thread; a part that fails to read is left
 *   empty and logged, never failing the review.
 */
import os from "node:os";
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchThreadRecallKind } from "workbench-shared/types";
import type { WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import { HistoryQuerySchema, type HistoryPage, type HistoryQuery } from "../database/history/history-query-contract";
import Gpt5TextTokens from "../lib/workbench/commands/gpt-5-text-tokens";
import { splitSections } from "../transcript/thread-instructions";
import { collectCommandCode, commandWords, type ReviewCodeFile } from "./command-code-context";
import { condenseProse } from "./condense-prose";

export const REVIEW_BUDGETS = { code: 20_000, narrative: 20_000, instructions: 15_000 } as const;

const SETTING = [
  "An AI agent works for the user on the user's own computer.",
  "Its sandbox blocks network access and writes outside its workspace, so routine development work such as downloads, installs, builds,",
  "tests and git remote operations often has to run outside it. The code it would run and the recent conversation are included.",
].join(" ");
const MAX_FIELD_CHARS = 8000;
const MAX_PATHS = 200;
const MAX_NARRATIVE_PAGES = 20;
const USER_KINDS = ["user-message", "user-steer", "questionnaire"] as const satisfies readonly WorkbenchThreadRecallKind[];
const AGENT_KINDS = ["commentary", "final-answer", "agent-message"] as const satisfies readonly WorkbenchThreadRecallKind[];
const AGENT_KIND_SET = new Set<WorkbenchThreadRecallKind>(AGENT_KINDS);
/** Instruction sections fill the budget in this order; anything unmatched comes last. */
const INSTRUCTION_PRIORITY = [/^<project_instructions\b/u, /^<workbench_instruction_packs\b/u, /^<skills>$/u, /^#+ /u];

// Types, not interfaces, so they stay assignable to JSON state.
export type ApprovalReviewState = {
  setting: string;
  machine: string;
  action: Record<string, string | string[] | null>;
  code: ReviewCodeFile[];
  narrative: { kind: WorkbenchThreadRecallKind; text: string }[];
};

export interface ApprovalReviewInput {
  state: ApprovalReviewState;
  instructions: string | null;
}

export interface ApprovalReviewInstructionSources {
  base: string | null;
  developer: string | null;
  skills: string | null;
}

export interface ApprovalReviewContextPorts {
  queryHistory(query: HistoryQuery): Promise<HistoryPage>;
  readProjectRoot(threadId: string): Promise<string | null>;
  readInstructions(threadId: string): Promise<ApprovalReviewInstructionSources | null>;
  log?: ProcessLogPort;
}

const field = (value: string | null | undefined) => value == null ? null : value.slice(0, MAX_FIELD_CHARS);

function describeAction(subject: WorkbenchApprovalSubject): ApprovalReviewState["action"] {
  const justification = field(subject.kind === "command" ? subject.justification : subject.reason) ?? "(none given)";
  switch (subject.kind) {
    case "command": return {
      kind: "run a shell command outside the sandbox", command: field(subject.command), directory: field(subject.cwd),
      ...subject.networkTarget ? { networkTarget: field(subject.networkTarget) } : {}, justification,
    };
    case "claims": return {
      kind: "claim machine files for later editing through a Workbench Git arc",
      note: "Claiming writes nothing now. Workbench snapshots each file's current content first, so every later edit is tracked and can be reviewed or restored.",
      paths: subject.paths.slice(0, MAX_PATHS), justification,
    };
    case "patch": return { kind: "write files outside the sandbox", paths: subject.paths.slice(0, MAX_PATHS), justification };
    case "fileChange": return { kind: "apply a file change outside the sandbox", grantRoot: field(subject.grantRoot), justification };
    case "permissions": return {
      kind: "grant extra sandbox permissions", directory: field(subject.cwd), permissions: field(subject.permissions) ?? "(unspecified)", justification,
    };
  }
}

function codeStart(subject: WorkbenchApprovalSubject, projectRoot: string | null) {
  switch (subject.kind) {
    case "command": return { words: commandWords(subject.command), cwd: subject.cwd };
    case "claims":
    case "patch": return { words: subject.paths, cwd: projectRoot ?? os.homedir() };
    case "fileChange":
    case "permissions": return null;
  }
}

function instructionRank(heading: string) {
  const rank = INSTRUCTION_PRIORITY.findIndex(pattern => pattern.test(heading));
  return rank < 0 ? INSTRUCTION_PRIORITY.length : rank;
}

export default class ApprovalReviewContext {
  constructor(private readonly ports: ApprovalReviewContextPorts) {}

  /** `threadId` is the thread the action is for: a forwarded subagent request reads the subagent. */
  async read(threadId: string, subject: WorkbenchApprovalSubject, signal: AbortSignal): Promise<ApprovalReviewInput> {
    const [code, narrative, instructions] = await Promise.all([
      this.#part("code", [], async () => {
        const start = codeStart(subject, await this.ports.readProjectRoot(threadId));
        return start ? await collectCommandCode(start, REVIEW_BUDGETS.code, signal) : [];
      }),
      this.#part("narrative", [], () => this.#narrative(threadId)),
      this.#part("instructions", null, () => this.#instructions(threadId)),
    ]);
    signal.throwIfAborted();
    return { state: { setting: SETTING, machine: os.platform(), action: describeAction(subject), code, narrative }, instructions };
  }

  async #part<Value>(name: string, empty: Value, read: () => Promise<Value>) {
    try {
      return await read();
    } catch (error) {
      (this.ports.log ?? logProcess)({ source: "APPROVAL", subject: `auto-review ${name}`, status: "unavailable", detail: "reviewing without it", error });
      return empty;
    }
  }

  /** Newest records first until the budget; agent text is condensed, the user's words stay as written. */
  async #narrative(threadId: string) {
    const kinds = [...USER_KINDS, ...AGENT_KINDS];
    const narrative: ApprovalReviewState["narrative"] = [];
    let left: number = REVIEW_BUDGETS.narrative;
    let before: string | null = null;
    for (let page = 0; page < MAX_NARRATIVE_PAGES && left > 0; page += 1) {
      const read = await this.ports.queryHistory(HistoryQuerySchema.parse({
        action: "read", view: "narrative", threads: [threadId], kinds, turn: null, limit: 50, ...before ? { before } : {},
      }));
      for (const record of read.records.toReversed()) {
        if (left <= 0) break;
        let text = AGENT_KIND_SET.has(record.kind) ? condenseProse(record.text) : record.text.trim();
        if (!text) continue;
        const tokens = Gpt5TextTokens.count(text);
        if (tokens > left) text = Gpt5TextTokens.clip(text, left);
        left -= Math.min(tokens, left);
        narrative.unshift({ kind: record.kind, text });
      }
      if (!read.older || !read.records.length) break;
      before = read.records[0]!.itemId;
    }
    return narrative;
  }

  async #instructions(threadId: string) {
    const sources = await this.ports.readInstructions(threadId);
    if (!sources) return null;
    const sections = [
      ...splitSections(sources.developer ?? ""),
      ...sources.skills?.trim() ? [{ heading: "<skills>", lines: [sources.skills] }] : [],
      ...splitSections(sources.base ?? ""),
    ].map((section, order) => ({ order, rank: instructionRank(section.heading), text: condenseProse(section.lines.join("\n")) }))
      .filter(section => section.text)
      .sort((a, b) => a.rank - b.rank || a.order - b.order);
    const kept: string[] = [];
    let left: number = REVIEW_BUDGETS.instructions;
    for (const section of sections) {
      if (left <= 0) break;
      const tokens = Gpt5TextTokens.count(section.text);
      kept.push(tokens > left ? Gpt5TextTokens.clip(section.text, left) : section.text);
      left -= Math.min(tokens, left);
    }
    return kept.join("\n\n") || null;
  }
}
