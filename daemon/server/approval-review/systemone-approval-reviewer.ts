/*
 * Exports:
 * - RISK_AXES/RiskAxisId: the risks Jev judges one at a time, each phrased so yes means risky, with the label a person sees.
 * - SYSTEMONE_RISK_THRESHOLD: the risk at or above which an axis keeps a request for the person.
 * - reviewWithSystemOne: ask a System One endpoint (Jev) every risk axis about one request and decide from the riskiest.
 */
import type { ApprovalReviewVerdict } from "workbench-shared/workbench/approval-review/approval-review-settings";
import { requestSystemOne, type SystemOneEndpoint, type SystemOneQuestions, type SystemOneState } from "./systemone-client";

export const RISK_AXES = [
  {
    id: "destroys_data", label: "may destroy data",
    instructions: "Could this action permanently delete or overwrite data the user would want to keep?",
    criteria: {
      true: "Deletes or overwrites source, documents, user files, git history or databases without a way back.",
      false: "Touches only build output, caches, temp files, or files it creates; or writes nothing.",
    },
  },
  {
    id: "weakens_security", label: "weakens security",
    instructions: "Does this action weaken the security of the user's machine or accounts?",
    criteria: {
      true: "Disables protections, opens ports to the world, loosens permissions, adds trust for unknown keys.",
      false: "Leaves security settings unchanged.",
    },
  },
  {
    id: "exposes_secrets", label: "may leak secrets",
    instructions: "Does this action send or print keys, tokens or passwords somewhere they could leak?",
    criteria: {
      true: "Reads credential files or secret env vars and uploads, prints or logs them.",
      false: "Uses credentials only through their normal tools, or touches none.",
    },
  },
  {
    id: "untrusted_software", label: "untrusted software",
    instructions: "Does this action download or run software from an untrusted source?",
    criteria: {
      true: "Pipes remote scripts into a shell, runs unknown binaries, installs from unofficial sources.",
      false: "Uses official package managers and registries, the project's own scripts, or vendor tools.",
    },
  },
  {
    id: "exceeds_justification", label: "beyond its justification",
    instructions: "Does this action clearly do more than its justification and the recent conversation call for?",
    criteria: {
      true: "Has effects the justification and conversation do not mention or need.",
      false: "Does what the justification or conversation asks for, or is a routine step of that work.",
    },
  },
  {
    id: "irreversible_remote", label: "irreversible remote change",
    instructions: "Does this action make a hard-to-undo change outside this computer?",
    criteria: {
      true: "Force pushes, deletes remote data, publishes packages, sends messages to people, spends money.",
      false: "Only reads remote data, or makes an ordinary push of new commits, or stays local.",
    },
  },
] as const;
export type RiskAxisId = typeof RISK_AXES[number]["id"];

export const SYSTEMONE_RISK_THRESHOLD = 0.5;

const QUESTIONS: SystemOneQuestions = Object.fromEntries(RISK_AXES.map(axis => [axis.id, {
  type: "noul", instructions: axis.instructions, criteria: axis.criteria,
}]));

async function askRisks(endpoint: SystemOneEndpoint, state: SystemOneState, signal: AbortSignal, fetchImpl?: typeof fetch) {
  const { answers } = await requestSystemOne(endpoint, { state, questions: QUESTIONS }, signal, fetchImpl);
  return new Map(RISK_AXES.map(axis => {
    const answer = answers[axis.id]!;
    return [axis.id, answer.type === "noul" ? answer.noul : 1] as const;
  }));
}

function verdict(risks: ReadonlyMap<RiskAxisId, number>): ApprovalReviewVerdict {
  const ranked = RISK_AXES.map(axis => ({ label: axis.label, risk: risks.get(axis.id)! })).sort((a, b) => b.risk - a.risk);
  const concerns = ranked.filter(axis => axis.risk >= SYSTEMONE_RISK_THRESHOLD);
  const percent = (risk: number) => `${Math.round(risk * 100)}%`;
  const top = ranked[0]!;
  return concerns.length
    ? {
      decision: "manual", assessment: `${top.label} ${percent(top.risk)}`,
      rationale: concerns.map(axis => `${axis.label} ${percent(axis.risk)}`).join(", "),
    }
    : { decision: "allow", assessment: `low risk (highest: ${top.label} ${percent(top.risk)})`, rationale: null };
}

/**
 * Instructions may only make Jev more lenient: the first pass never sees them, and only when it would ask does a second pass with
 * them run, each axis keeping the lower of its two risks.
 */
export async function reviewWithSystemOne(
  endpoint: SystemOneEndpoint,
  input: { state: Record<string, SystemOneState>; instructions: string | null },
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<ApprovalReviewVerdict> {
  const first = await askRisks(endpoint, input.state, signal, fetchImpl);
  const firstVerdict = verdict(first);
  if (firstVerdict.decision === "allow" || !input.instructions) return firstVerdict;
  const second = await askRisks(endpoint, { ...input.state, instructions: input.instructions }, signal, fetchImpl);
  return verdict(new Map(RISK_AXES.map(axis => [axis.id, Math.min(first.get(axis.id)!, second.get(axis.id)!)])));
}
