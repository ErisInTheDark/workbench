/*
 * Exports:
 * - ChildUserDecision: a request on a child thread only the user may answer: an outside-sandbox approval or a permission questionnaire.
 * - ChildUserDecisionAnswer: the answer that settles one, in its own kind's terms.
 * - SubagentApprovalChoice: a parent's answer to its child's user decision: forward it to the user, or deny it.
 * - resolveSubagentApproval: decide a child's one pending user decision by that choice and report the outcome to the parent.
 */
import type { WorkbenchApprovalDecision, WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import type { WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "workbench-shared/types";

export type ChildUserDecision =
  | { kind: "approval"; requestKey: string; subject: WorkbenchApprovalSubject }
  /** `request.permission` names what it grants. */
  | { kind: "permission"; requestKey: string; request: WorkbenchUserInputRequest };

export type ChildUserDecisionAnswer =
  | { kind: "approval"; decision: WorkbenchApprovalDecision }
  | { kind: "permission"; response: WorkbenchUserInputResponse };

export type SubagentApprovalChoice =
  | { kind: "forward"; justification: string | null }
  | { kind: "deny"; feedback: string | null };

/** Every permission reader treats an answer naming no option as a denial. */
const DENIED_PERMISSION: WorkbenchUserInputResponse = { answers: {} };

/**
 * The user sees the child's request on the parent's thread, its subject naming the child as requester, with the child's reason unless
 * the parent words it itself. Saved command rules would bind the parent's project, never the child's, so a forwarded command cannot be
 * remembered. A forwarded permission keeps its subject and options, so the user's answer means to the child exactly what it means on
 * the parent.
 */
function forwarded(decision: ChildUserDecision, requester: string, justification: string | null): ChildUserDecision {
  if (decision.kind === "permission") {
    const { request } = decision;
    const questions = justification === null ? request.questions : request.questions.map(question => ({ ...question, question: justification }));
    return { ...decision, request: { ...request, questions, ...request.permission ? { permission: { ...request.permission, requester } } : {} } };
  }
  const { subject } = decision;
  return {
    ...decision,
    subject: subject.kind === "command"
      ? { ...subject, ...justification === null ? {} : { justification }, rememberable: false, requester }
      : { ...subject, ...justification === null ? {} : { reason: justification }, requester },
  };
}

function describeOutcome(name: string, answer: ChildUserDecisionAnswer) {
  if (answer.kind === "approval") {
    return answer.decision.kind === "decline" ? `The user denied ${name}'s request.` : `The user approved ${name}'s request.`;
  }
  const chosen = Object.values(answer.response.answers).flatMap(({ answers }) => answers);
  return chosen.length ? `The user chose ${chosen.map(label => `"${label}"`).join(", ")} for ${name}'s request.` : `The user denied ${name}'s request.`;
}

export async function resolveSubagentApproval(child: {
  name: string;
  threadId: string;
  read(): Promise<readonly ChildUserDecision[]>;
  decide(requestKey: string, answer: ChildUserDecisionAnswer): Promise<unknown>;
  /** Ask the user on the parent's thread. */
  ask(decision: ChildUserDecision, signal: AbortSignal): Promise<ChildUserDecisionAnswer>;
  /** Give the child the parent's reason for a denial its answer cannot carry. */
  tell(feedback: string): Promise<unknown>;
}, choice: SubagentApprovalChoice, signal: AbortSignal) {
  const pending = await child.read();
  if (pending.length !== 1) {
    throw new Error(pending.length
      ? `${child.name} has ${pending.length} pending requests; wait until only one remains.`
      : `${child.name} has no pending approval or permission request.`);
  }
  const [request] = pending as [ChildUserDecision];
  if (choice.kind === "deny") {
    const feedback = choice.feedback ? { feedback: choice.feedback } : {};
    await child.decide(request.requestKey, request.kind === "approval"
      ? { kind: "approval", decision: { kind: "decline", ...feedback } }
      : { kind: "permission", response: DENIED_PERMISSION });
    if (request.kind === "permission" && choice.feedback) await child.tell(choice.feedback);
    return `Denied ${child.name}'s request.`;
  }
  const answer = await child.ask(forwarded(request, child.threadId, choice.justification), signal);
  if (answer.kind !== request.kind) throw new Error(`The user's answer does not fit ${child.name}'s request.`);
  await child.decide(request.requestKey, answer);
  return describeOutcome(child.name, answer);
}
