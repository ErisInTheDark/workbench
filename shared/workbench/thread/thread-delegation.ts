/*
 * Exports:
 * - ThreadDelegateSchema/ThreadDelegate: the personal agent thread that acted for the user, as its target thread records it.
 * - DELEGATED_INPUT_KINDS/DelegatedInputKind: what one envelope carries: the user's words, or an action the agent took.
 * - createDelegatedInputText/readDelegatedInputText: wrap and read input a personal agent sent for the user; only the daemon
 *   writes the envelope, so a part that reads as one is the user's instruction, or record, through that agent.
 * - createDelegatedProposalSubject/readDelegatedProposalSubject: an accept or rescind record's proposal and commit.
 * - DelegatedAction/readDelegatedInput: a message's parts with delegated envelopes opened, the agent that sent them and the actions
 *   they report.
 */
import { z } from "workbench-shared/schema";
import { defineTagWrapper } from "./tag-wrapper.ts";
import { DELEGATED_MANAGE_OPERATIONS } from "./thread-grants.ts";

export const ThreadDelegateSchema = z.object({ threadId: z.string().min(1), title: z.string() }).strict();
export type ThreadDelegate = z.infer<typeof ThreadDelegateSchema>;

const DELEGATED_TAG_WRAPPER = defineTagWrapper("wb:delegated", { attributes: ["from", "thread", "kind", "subject"] as const });

/**
 * `input`: the user's own words, sent through the agent. Every other kind reports what the agent did to this thread: `answer`
 * restates a questionnaire answer, `accept` and `rescind` a proposal (subject: createDelegatedProposalSubject; text: its title),
 * and each manage operation its result.
 */
export const DELEGATED_INPUT_KINDS = ["input", "answer", "accept", "rescind", ...DELEGATED_MANAGE_OPERATIONS] as const;
export type DelegatedInputKind = typeof DELEGATED_INPUT_KINDS[number];

export function createDelegatedInputText(text: string, delegate: ThreadDelegate, kind: DelegatedInputKind = "input", subject = "") {
  const body = text.trim();
  if (!body) throw new Error("Delegated input needs text.");
  return DELEGATED_TAG_WRAPPER.wrap(body, { from: delegate.title, thread: delegate.threadId, kind, subject });
}

/** The delegate, kind, subject and text a text part carries; null for anything else. */
export function readDelegatedInputText(value: string):
  { delegate: ThreadDelegate; kind: DelegatedInputKind; subject: string; text: string } | null {
  const parsed = DELEGATED_TAG_WRAPPER.read(value);
  const threadId = parsed?.attributes.thread.trim();
  const text = parsed?.body.trim();
  const kind = DELEGATED_INPUT_KINDS.find(candidate => candidate === parsed?.attributes.kind);
  if (!parsed || !threadId || !text || !kind) return null;
  return { delegate: { threadId, title: parsed.attributes.from.trim() }, kind, subject: parsed.attributes.subject.trim(), text };
}

/** An `accept` or `rescind` subject: the proposal, and for an accepted one the commit it landed as. */
export function createDelegatedProposalSubject(proposalId: string, committedSha: string | null) {
  return committedSha ? `${proposalId} ${committedSha}` : proposalId;
}

export function readDelegatedProposalSubject(subject: string) {
  const [proposalId = "", committedSha] = subject.split(" ");
  return { proposalId: proposalId || null, committedSha: committedSha || null };
}

export type DelegatedAction =Omit<NonNullable<ReturnType<typeof readDelegatedInputText>>, "kind"> & { kind: Exclude<DelegatedInputKind, "input"> };

/**
 * A message's parts with each delegated envelope opened to its text, the agent the first one names, and the actions they report
 * (empty when they carry the user's words); null when none is delegated.
 */
export function readDelegatedInput<Part extends { type: string }>(parts: readonly Part[]):
  { delegate: ThreadDelegate; actions: DelegatedAction[]; parts: Part[] } | null {
  let delegate: ThreadDelegate | null = null;
  const actions: DelegatedAction[] = [];
  const opened = parts.map(part => {
    const read = part.type === "text" && "text" in part && typeof part.text === "string" ? readDelegatedInputText(part.text) : null;
    if (!read) return part;
    delegate ??= read.delegate;
    if (read.kind !== "input") actions.push({ ...read, kind: read.kind });
    return { ...part, text: read.text };
  });
  return delegate ? { delegate, actions, parts: opened } : null;
}
