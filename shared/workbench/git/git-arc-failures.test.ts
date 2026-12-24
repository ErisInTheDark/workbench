/*
 * Exports: none. Protect failure facts and independent recovery obligations.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createGitArcFailureFromError, createGitArcOperationRejected, describeGitArcFailure, formatGitArcFailureText, formatGitArcFailureReceipt, parseGitArcFailureEnvelope, parseGitArcFailureReceipt, type GitArcFailure } from "./git-arc-failures";
import { GitArcRejectionError } from "./git-arc-rejections";

const ref = "a".repeat(40);
test("typed rejection receipts preserve escaped facts and keep diagnostics agent-only", () => {
  const failure = {
    ...createGitArcFailureFromError("arcClaims", new GitArcRejectionError({
      reason: "unclaimedRemoval", paths: ["line\nbreak.ts", "tab\tpath.ts"],
    }, "agent-only-detail --inherit")),
    workspace: { failedRootIds: ["web"], completedRootIds: ["api"], stage: "operation" as const },
  };
  assert.deepEqual(parseGitArcFailureReceipt(formatGitArcFailureReceipt(failure)), failure);
  assert.doesNotMatch(describeGitArcFailure(failure).message, /agent-only-detail|--inherit/u);
  assert.match(formatGitArcFailureText(failure), /agent-only-detail/u);
});
const conflict = {
  owner: { checkpointCommit: ref, intentName: "fix\ncounts", lifecycle: "active", threadId: "thread", title: "a title" },
  overlaps: [{ claimedPath: "line\nbreak.ts", requestedPath: "line\nbreak.ts" }],
};

test("unclassified diagnostics remain agent evidence, not human presentation", () => {
  const diagnostic = 'MCP error -32602: [{"message":"agent-only-detail"}] Usage: wb git arc claims --inherit';
  const failure = createGitArcOperationRejected("arcClaims", diagnostic);
  const presentation = describeGitArcFailure(failure);
  assert.ok(presentation.message);
  assert.ok(!`${presentation.message} ${presentation.userHint ?? ""}`.includes("agent-only-detail"));
  assert.ok(formatGitArcFailureText(failure).includes(diagnostic));
  assert.deepEqual(parseGitArcFailureReceipt(formatGitArcFailureReceipt(failure)), failure);
});

test("oversized operation failures retain the command prefix, explicit failure and tail", () => {
  const warnings = Array.from({ length: 200 }, (_, index) => `warning: line ${index} will be replaced`).join("\n");
  const failure = createGitArcOperationRejected(
    "arcClaims",
    `Command failed: git add -A -- .\n${warnings}\nfatal: unable to write new index file\n${warnings}`,
  );

  assert.equal(failure.code, "operationRejected");
  assert.match(failure.message, /^Command failed: git add -A -- \./u);
  assert.match(failure.message, /fatal: unable to write new index file/u);
  assert.ok(failure.message.length <= 4_000);
});

test("failed compensation reports the operation's and the rollback's own errors", () => {
  const failure = createGitArcFailureFromError("arcStash", new AggregateError([
    new Error("Command failed: git restore\nfatal: Unable to create 'repo/.git/index.lock': File exists."),
    new Error("Command failed: git reset\nfatal: could not reset index file"),
  ], "Arc stash failed and worktree compensation also failed."));
  assert.ok(failure.code === "operationRejected");
  assert.match(failure.message, /^Arc stash failed and worktree compensation also failed\./u);
  assert.match(failure.message, /index\.lock': File exists/u);
  assert.match(failure.message, /could not reset index file/u);
});

test("plain failures preserve collision facts without a duplicate JSON envelope", () => {
  const failure: GitArcFailure = { action: "arcStart", code: "siblingClaimCollision", conflicts: [conflict], version: 1 };
  const output = formatGitArcFailureReceipt(failure);
  assert.ok(output.startsWith("arc failure "));
  assert.deepEqual(parseGitArcFailureReceipt(output), failure);
  assert.match(describeGitArcFailure(failure).agentRecovery!, /git_arc_wait/u);
  const activeRecovery = describeGitArcFailure({ ...failure, action: "arcClaims" }).agentRecovery!;
  assert.match(activeRecovery, /git_plan_claims/u);
});

test("collision text says how many overlaps the bounded list hides and how a child recovers them all at once", () => {
  const failure: GitArcFailure = {
    action: "arcStart", code: "siblingClaimCollision", conflicts: [{ ...conflict, overlapCount: 208 }], version: 1,
  };
  assert.deepEqual(parseGitArcFailureReceipt(formatGitArcFailureReceipt(failure)), failure);
  assert.match(formatGitArcFailureText(failure), /and 207 more/u);
  assert.match(describeGitArcFailure(failure).agentRecovery!, /fromPlan/u);
  assert.doesNotMatch(formatGitArcFailureText({ ...failure, conflicts: [conflict] }), /more/u);
});

test("mixed drift and collision receipts defer baseline recovery until claims clear", () => {
  const failure: GitArcFailure = {
    action: "arcStart", code: "planDrift", commits: [], conflicts: [conflict], dirtyPaths: [],
    headMovement: "same", planRef: ref, snapshotPaths: ["one.ts"], comparison: null, version: 1,
  };
  assert.deepEqual(parseGitArcFailureReceipt(formatGitArcFailureReceipt(failure)), failure);
  const recovery = describeGitArcFailure(failure).agentRecovery!;
  assert.match(recovery, /git_arc_wait/u);
  assert.doesNotMatch(recovery, /git_arc_diff|git_plan_claims|git_plan_start/u);
});

test("drift comparison survives receipts and large envelopes without leaking into human presentation", () => {
  const comparison = Array.from({ length: 30 }, (_, index) => ({
    additions: index + 1, deletions: index, binary: index === 0,
    kind: "update" as const,
    path: `src/${"long-path/".repeat(30)}file-${index}\tline\nbreak.ts`,
  }));
  const failure: GitArcFailure = {
    action: "arcStart", code: "planDrift", commits: [], conflicts: [], dirtyPaths: [],
    headMovement: "same", planRef: ref, snapshotPaths: ["one.ts"], version: 1,
    comparison,
  };
  const receipt = formatGitArcFailureReceipt(failure);
  assert.deepEqual(parseGitArcFailureReceipt(receipt), failure);
  const output = formatGitArcFailureText(failure);
  assert.ok(output.length > 8_000);
  assert.deepEqual(parseGitArcFailureEnvelope({ error: output, gitArcFailure: failure })?.gitArcFailure, failure);
  for (const text of [receipt, output]) assert.match(text, /total \+465 -435 \(900 changed lines\)/u);
  const presentation = describeGitArcFailure(failure);
  assert.ok(!`${presentation.message} ${presentation.userHint}`.includes("long-path"));
});

test("existing drift receipts remain readable without comparison facts", () => {
  const failure = {
    action: "arcStart", code: "planDrift", commits: [], conflicts: [], dirtyPaths: [],
    headMovement: "same", planRef: ref, snapshotPaths: ["one.ts"], version: 1,
  };
  const historical = `arc failure arcStart planDrift
conflicts 0
plan-ref ${ref}
head same
snapshot 1
one.ts
dirty 0
commits 0
end failure`;
  const expected = { ...failure, comparison: null };
  assert.deepEqual(parseGitArcFailureReceipt(historical), expected);
  assert.deepEqual(parseGitArcFailureReceipt(`Workbench arc failure: ${JSON.stringify(failure)}`), expected);
});

test("receipts from provider-keyed owners remain readable", () => {
  const failure: GitArcFailure = {
    action: "arcStart", code: "siblingClaimCollision", conflicts: [conflict, { ...conflict, overlapCount: 9 }], version: 1,
  };
  const stored = { ...failure, conflicts: failure.conflicts.map(item => ({ ...item, owner: { ...item.owner, harness: "codex" } })) };
  assert.deepEqual(parseGitArcFailureReceipt(`Workbench arc failure: ${JSON.stringify(stored)}`), failure);
  const legacyText = formatGitArcFailureReceipt(failure).replace(/^(a{40})\t/gmu, "$1\tcodex\t");
  assert.notEqual(legacyText, formatGitArcFailureReceipt(failure));
  assert.deepEqual(parseGitArcFailureReceipt(legacyText), failure);
});

test("historical failures remain readable and truncated facts reject", () => {
  const failure: GitArcFailure = { action: "arcContinue", code: "acceptedProposals", claimedPaths: [], proposals: [{ proposalId: "accepted", commitSha: ref }], version: 1 };
  assert.deepEqual(parseGitArcFailureReceipt(`Workbench arc failure: ${JSON.stringify(failure)}`), failure);
  assert.equal(parseGitArcFailureReceipt(formatGitArcFailureReceipt(failure).split("\nend failure")[0]!), null);
});
