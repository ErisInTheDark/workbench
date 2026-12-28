/*
 * No production exports. Tests protect the Jev boundary: a request auto-approves only when every risk axis is low, the riskiest axis
 * is named, instructions can only lower risk, and bad replies never decide.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { RISK_AXES, reviewWithSystemOne, SYSTEMONE_RISK_THRESHOLD, type RiskAxisId } from "./systemone-approval-reviewer";

const endpoint = { label: "Jev", url: "https://example.test/v1/systemone", model: "jev-latest", apiKey: "secret" };
const state = { action: { command: "git push --force origin main" } };
const signal = () => new AbortController().signal;

function risks(overrides: Partial<Record<RiskAxisId, number>> = {}) {
  return { model: "jev-test", answers: Object.fromEntries(RISK_AXES.map(axis => [axis.id, { type: "noul", noul: overrides[axis.id] ?? 0.05 }])) };
}

/** Replies in order, recording each request body. */
function replies(...bodies: Array<{ body: unknown; status?: number }>) {
  const sent: Array<{ state: Record<string, unknown>; questions: Record<string, { type: string }> }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    const next = bodies[sent.length - 1] ?? bodies.at(-1)!;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, sent };
}

test("every axis below the threshold allows in one call; any axis at it asks and names the riskiest", async () => {
  const low = replies({ body: risks({ destroys_data: SYSTEMONE_RISK_THRESHOLD - 0.01 }) });
  assert.equal((await reviewWithSystemOne(endpoint, { state, instructions: "be lenient" }, signal(), low.fetchImpl)).decision, "allow");
  assert.equal(low.sent.length, 1);
  assert.deepEqual(Object.keys(low.sent[0]!.questions).sort(), RISK_AXES.map(axis => axis.id).sort());
  assert.equal("instructions" in low.sent[0]!.state, false);

  const risky = replies({ body: risks({ irreversible_remote: 0.91, destroys_data: SYSTEMONE_RISK_THRESHOLD }) });
  const verdict = await reviewWithSystemOne(endpoint, { state, instructions: null }, signal(), risky.fetchImpl);
  assert.equal(verdict.decision, "manual");
  assert.equal(verdict.assessment, "irreversible remote change 91%");
  assert.match(verdict.rationale ?? "", /irreversible remote change 91%.*may destroy data 50%/u);
});

test("instructions only run when the first pass asks, and can lower an axis but never raise one", async () => {
  const lowered = replies({ body: risks({ exceeds_justification: 0.7 }) }, { body: risks({ exceeds_justification: 0.2, destroys_data: 0.95 }) });
  const verdict = await reviewWithSystemOne(endpoint, { state, instructions: "agents may run project scripts" }, signal(), lowered.fetchImpl);
  assert.equal(lowered.sent.length, 2);
  assert.equal(lowered.sent[1]!.state.instructions, "agents may run project scripts");
  assert.equal(verdict.decision, "allow");

  const kept = replies({ body: risks({ exceeds_justification: 0.7 }) }, { body: risks({ exceeds_justification: 0.9 }) });
  const stillAsks = await reviewWithSystemOne(endpoint, { state, instructions: "be careful" }, signal(), kept.fetchImpl);
  assert.equal(stillAsks.assessment, "beyond its justification 70%");
});

test("HTTP failures and unexpected answers throw instead of deciding", async () => {
  const review = (body: unknown, status?: number) => reviewWithSystemOne(endpoint, { state, instructions: null }, signal(), replies({ body, status }).fetchImpl);
  await assert.rejects(review({}, 401), /HTTP 401/u);
  await assert.rejects(review({ answers: {} }), /unexpected/u);
  await assert.rejects(review(risks({ destroys_data: 1.5 })), /unexpected/u);
  const { answers } = risks();
  await assert.rejects(review({ answers: { ...answers, weakens_security: { type: "choice", choice: "yes", confidence: 1 } } }), /unexpected/u);
});
