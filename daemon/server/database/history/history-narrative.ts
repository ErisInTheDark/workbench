/*
 * Exports:
 * - HistoryNarrativeItem: one stored item with the facts narrative classification needs.
 * - isNarrativeUserMessage: whether a user message reads as user-visible conversation, deciding each turn's first message.
 * - narrativeRecords: the user-visible records of one item under selected kinds: messages, steers, agent messages (`:agent<n>` for
 *   those a user message carries), questionnaire answers (`:answer<n>` for background answers and reactions a steer delivers beside other
 *   input), proof-of-work filings, user file messages as commentary and extracted plans,
 *   with plans dropped when their parent message is already selected.
 * - retainedNarrativeRecord: best-effort record for retained text of a retention-expired item.
 * - extractPlanBlocks: collect outer `<plan>` blocks from assistant Markdown, ignoring fenced code.
 */
import type { WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "workbench-shared/types";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/database/transcript/workbench-transcript-item-projection";
import {
  readWorkbenchAgentMessageInput, readWorkbenchAgentMessageItem, splitWorkbenchAgentMessageInput, type WorkbenchAgentMessage,
} from "workbench-shared/workbench/thread/thread-agent-message";
import { mergeProofs, presentProofOfWork, type ProofOfWork, type ProofOfWorkChecklist } from "workbench-shared/workbench/thread/proof-of-work";
import { isThreadItemVisible } from "workbench-shared/workbench/thread/thread-item-visibility";
import {
  getQuestionnairePromptText,
  getQuestionnaireTopicLabel,
  getSingleQuestionnaireSummaryLabel,
} from "workbench-shared/workbench/thread/thread-questionnaire-transcript";
import {
  isWorkbenchHiddenSystemSteerInput, readWorkbenchSteerAnswers, type WorkbenchSteerAnswer,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import { WorkbenchReactions } from "workbench-shared/workbench/thread/thread-reactions";
import { unwrapWorkbenchSteerDisplayInput } from "workbench-shared/workbench/thread/thread-steer-display";
import { isAgentScreenshotSteerUserMessage } from "workbench-shared/workbench/thread/thread-steer-markers";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readFiledProofs } from "workbench-shared/workbench/thread/workflow-modes";
import { readUserFileMessage } from "workbench-shared/workbench/thread/user-file-message";
import { historyRecordRef, type HistoryNarrativeKind, type HistoryRecord, type HistoryRecordPart } from "./history-query-contract.ts";

const IMAGE_PLACEHOLDER = "<an image was sent>";

export interface HistoryNarrativeItem {
  publicId: string;
  threadId: string;
  turnId: string;
  harness: string;
  item: WorkbenchProjectedTranscriptItem;
  /** Stored delivery route of a user message; steers stay steers wherever they land. */
  inputKind: string | null;
  /** The turn's first user-visible user message opens it; every later one is a steer. */
  opensTurn: boolean;
  hiddenChecklists: readonly ProofOfWorkChecklist[];
}

/** Held agent messages opening a turn are not the user's words. */
export function isNarrativeUserMessage(item: WorkbenchProjectedTranscriptItem) {
  return item.type === "userMessage"
    && !isAgentScreenshotSteerUserMessage(item)
    && !isWorkbenchHiddenSystemSteerInput(item.content)
    && unwrapWorkbenchSteerDisplayInput(splitWorkbenchAgentMessageInput(item.content).rest).length > 0;
}

function renderUserInput(input: readonly UserInput[]) {
  return unwrapWorkbenchSteerDisplayInput(input).map((part) => {
    switch (part.type) {
      case "text": return part.text.trim();
      case "image":
      case "localImage": return IMAGE_PLACEHOLDER;
      case "skill": return `Skill: ${part.name} (${part.path})`;
      case "mention": return `Mention: ${part.name} (${part.path})`;
      case "file": return `File: ${part.name} (${part.path})`;
    }
  }).filter(Boolean).join("\n\n");
}

function renderAgentMessage(message: WorkbenchAgentMessage) {
  return `Agent message from ${message.senderName} (${message.senderThreadId})\n\n${message.message}`;
}

function renderQuestionnaire(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  return request.questions.map((question, index) => {
    const answers = response.answers[question.id]?.answers.map(answer => answer.trim()).filter(Boolean) ?? [];
    if (!answers.length) return "";
    const descriptions = new Map(question.options.map(option => [option.label, option.description.trim()]));
    const prompt = getQuestionnairePromptText(request, question, index)
      || (request.questions.length === 1
        ? question.question.trim() || getSingleQuestionnaireSummaryLabel(request)
        : getQuestionnaireTopicLabel(question, index))
      || `Question ${index + 1}`;
    const rendered = question.reaction ? renderReactionAnswer(answers) : answers.map((answer) => {
      const description = descriptions.get(answer);
      return description ? `**${answer}** — ${description}` : `**${answer}**`;
    }).join("; ");
    return `**Q: ${prompt}**\n\nA: ${rendered}`;
  }).filter(Boolean).join("\n\n");
}

/** Reaction picks by their labels, then the note. */
function renderReactionAnswer(answers: readonly string[]) {
  const { picked, note } = WorkbenchReactions.read(answers);
  const labels = picked.map(reaction => `**${WorkbenchReactions.get(reaction).label}**`).join(", ");
  return [labels, note].filter(Boolean).join(" — ");
}

/**
 * A background answer a steer delivered, read like the questionnaire it answers; reactions by their labels, then the note. One set
 * aside answers every question with what the user did instead.
 */
function renderSteerAnswer(answer: WorkbenchSteerAnswer) {
  if (answer.setAside) {
    const outcome = answer.setAside === "todo" ? "*turned into a thread todo*" : "*dismissed*";
    return Object.values(answer.questions).map(question => `**Q: ${question.trim()}**\n\nA: ${outcome}`).join("\n\n");
  }
  return Object.entries(answer.questions).flatMap(([id, question]) => {
    const answers = answer.response.answers[id]?.answers.map(value => value.trim()).filter(Boolean) ?? [];
    if (!answers.length) return [];
    if (answer.reactionQuestionIds.includes(id)) return [`**Q: ${question.trim()}**\n\nA: ${renderReactionAnswer(answers)}`];
    return [`**Q: ${question.trim()}**\n\nA: ${answers.map(value => `**${value}**`).join("; ")}`];
  }).join("\n\n");
}

/** Empty when every filed proof belongs to a hidden checklist. */
function renderProofOfWork(proof: ProofOfWork, hiddenChecklists: readonly ProofOfWorkChecklist[]) {
  const { answered, notApplicable } = presentProofOfWork(mergeProofs([proof]), hiddenChecklists);
  return [
    answered.map(({ answer, id }) => `- **${id}:** ${answer}`).join("\n"),
    notApplicable.length ? `Not applicable: ${notApplicable.map(({ id }) => id).join(", ")}` : "",
  ].filter(Boolean).join("\n\n");
}

interface CodeFence { marker: "`" | "~"; size: number }

export function extractPlanBlocks(markdown: string) {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: string[] = [];
  let fence: CodeFence | null = null;
  let start: number | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (fence) {
      if (new RegExp(`^(?: {0,3})${fence.marker}{${fence.size},}\\s*$`, "u").test(line)) fence = null;
      continue;
    }
    const opener = /^(?: {0,3})(`{3,}|~{3,})/u.exec(line)?.[1];
    if (opener) {
      fence = { marker: opener[0] as CodeFence["marker"], size: opener.length };
      continue;
    }
    if (start === null) {
      if (/^<plan>\s*$/iu.test(line.trim())) start = index;
      continue;
    }
    if (/^<\/plan>\s*$/iu.test(line.trim())) {
      blocks.push(lines.slice(start, index + 1).join("\n").trim());
      start = null;
    }
  }
  return blocks;
}

function stripOuterPlanTag(value: string) {
  const normalized = value.trim();
  return /^<plan>\s*\n?([\s\S]*?)\n?\s*<\/plan>$/iu.exec(normalized)?.[1]?.trim() ?? normalized;
}

interface PrimaryRecord {
  kind: HistoryNarrativeKind;
  text: string;
  /** Set for a record that is one part of its item. */
  part?: HistoryRecordPart;
}

/** A user message carrying agent messages reads as each of them, then the user's own words. */
function userMessageRecords(source: HistoryNarrativeItem, content: readonly UserInput[]): PrimaryRecord[] {
  const agentMessage = readWorkbenchAgentMessageInput(content);
  if (agentMessage) return [{ kind: "agent-message", text: renderAgentMessage(agentMessage) }];
  const { messages, rest } = splitWorkbenchAgentMessageInput(content);
  const steer = source.inputKind === "steer" || !source.opensTurn;
  return [
    ...messages.map((message, index): PrimaryRecord => ({ kind: "agent-message", text: renderAgentMessage(message), part: { kind: "agent", index } })),
    { kind: steer ? "user-steer" : "user-message", text: renderUserInput(rest) },
  ];
}

/** The item's own records before kind selection; none when it is not user-visible narrative. */
function primaryRecords(source: HistoryNarrativeItem): PrimaryRecord[] {
  const { item } = source;
  if (!isThreadItemVisible(source.harness, item)) return [];
  switch (item.type) {
    case "userMessage": {
      if (isAgentScreenshotSteerUserMessage(item)) return [];
      const answers = readWorkbenchSteerAnswers(item.content);
      if (isWorkbenchHiddenSystemSteerInput(item.content)) {
        return answers.map((answer, index) => ({ kind: "questionnaire", text: renderSteerAnswer(answer), ...answers.length > 1 ? { part: { kind: "answer", index } } : {} }));
      }
      return [
        ...answers.map((answer, index): PrimaryRecord => ({ kind: "questionnaire", text: renderSteerAnswer(answer), part: { kind: "answer", index } })),
        ...userMessageRecords(source, item.content),
      ];
    }
    case "functionCallOutput": {
      const message = readWorkbenchAgentMessageItem(item);
      return message ? [{ kind: "agent-message", text: renderAgentMessage(message) }] : [];
    }
    case "questionnaire":
    case "approval":
      return "request" in item ? [{ kind: "questionnaire", text: renderQuestionnaire(item.request, item.response) }] : [];
    case "agentMessage":
      return [{ kind: item.phase === "final_answer" ? "final-answer" : "commentary", text: item.text }];
    case "mcpToolCall": {
      const shown = readUserFileMessage(item);
      if (shown !== null) return [{ kind: "commentary", text: shown }];
      const proof = readFiledProofs(item);
      return proof ? [{ kind: "proof-of-work", text: renderProofOfWork(proof, source.hiddenChecklists) }] : [];
    }
    default:
      return [];
  }
}

export function narrativeRecords(source: HistoryNarrativeItem, kinds: ReadonlySet<HistoryNarrativeKind>): HistoryRecord[] {
  const primaries = primaryRecords(source);
  const primary = primaries.at(-1);
  if (!primary) return [];
  const base = { itemId: source.publicId, threadId: source.threadId, turnId: source.turnId, retained: false };
  const records: HistoryRecord[] = [];
  for (const record of primaries) {
    const text = record.text.trim();
    const ref = historyRecordRef(source.publicId, record.part);
    if (text && kinds.has(record.kind)) records.push({ ...base, kind: record.kind, ref, text });
  }
  if (source.item.type === "agentMessage" && kinds.has("plan") && !kinds.has(primary.kind)) {
    extractPlanBlocks(source.item.text).forEach((block, index) => {
      const plan = stripOuterPlanTag(block);
      if (plan) records.push({ ...base, kind: "plan", ref: historyRecordRef(source.publicId, { kind: "plan", index }), text: plan });
    });
  }
  return records;
}

export function retainedNarrativeRecord(
  retained: { itemId: string; threadId: string; turnId: string | null; role: "assistant" | "user"; text: string },
  kinds: ReadonlySet<HistoryNarrativeKind>,
): HistoryRecord | null {
  const kind: HistoryNarrativeKind = retained.role === "user" ? "user-message" : "commentary";
  const text = retained.text.trim();
  if (!text || !kinds.has(kind)) return null;
  return { itemId: retained.itemId, kind, ref: retained.itemId, retained: true, text, threadId: retained.threadId, turnId: retained.turnId };
}
