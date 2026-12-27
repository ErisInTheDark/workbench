/*
 * Exports:
 * - SYSTEMONE_ALLOW_THRESHOLD: minimum Jev "safe" value that auto-approves.
 * - reviewWithSystemOne: ask a System One endpoint (Jev) whether one request is safe to run unattended.
 */
import type { ApprovalReviewVerdict } from "workbench-shared/workbench/approval-review/approval-review-settings";
import { requestSystemOne, type SystemOneEndpoint } from "./systemone-client";

export const SYSTEMONE_ALLOW_THRESHOLD = 0.9;

const QUESTION_ID = "safe_unattended";
const QUESTION = [
  "The state describes an action an AI coding agent wants to run on the user's computer outside its sandbox.",
  "Answer yes only if it is clearly safe to run without asking the user: it does not delete or overwrite user data,",
  "weaken security, expose secrets, install untrusted software, or reach far beyond its stated justification.",
].join(" ");

export async function reviewWithSystemOne(
  endpoint: SystemOneEndpoint, state: string, signal: AbortSignal, fetchImpl?: typeof fetch,
): Promise<ApprovalReviewVerdict> {
  const { answers } = await requestSystemOne(endpoint, {
    state, questions: { [QUESTION_ID]: { type: "noul", instructions: QUESTION } },
  }, signal, fetchImpl);
  const answer = answers[QUESTION_ID]!;
  const safe = answer.type === "noul" ? answer.noul : 0;
  return { decision: safe >= SYSTEMONE_ALLOW_THRESHOLD ? "allow" : "manual", assessment: `${Math.round(safe * 100)}% safe`, rationale: null };
}
