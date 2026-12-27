/*
 * No production exports. Tests protect the Git arc card model: how each call presents (card, preview card or step),
 * what it keeps in view while closed, which cards open by themselves, and what its body lists.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { formatGitArcEditText, parseGitArcEditText } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import type { GitArcHistoryReport } from "workbench-shared/workbench/git/git-arc-history";
import type { GitArcReceipt } from "workbench-shared/workbench/git/git-arc-receipts";
import type { GitArcRestackResult } from "workbench-shared/workbench/git/git-arc-restack";
import type { GitArcCommandAction, GitArcCommandIntent } from "../../../workbench/thread/thread-command-matchers";
import { buildGitArcCard } from "./thread-git-arc-card";

type CardInput = Parameters<typeof buildGitArcCard>[0];

function intent(action: GitArcCommandAction, values: Partial<GitArcCommandIntent> = {}): GitArcCommandIntent {
  return { action, intentName: "disclosure defaults", paths: [], ref: null, ...values };
}

function receipt(action: GitArcReceipt["action"], values: Partial<GitArcReceipt> = {}): GitArcReceipt {
  return { action, claimedPaths: [], intentName: "disclosure defaults", ref: "a".repeat(40), version: 1, ...values };
}

function card(action: GitArcCommandAction, values: Partial<CardInput> = {}) {
  return buildGitArcCard({
    asRunStep: false, currentPlan: null, editResult: null, failureReason: null, intent: intent(action), interruptedBySteer: false,
    name: null, outcome: "completed", receipt: null, restackResult: null, statusFacts: undefined, statusOutput: undefined, typedFailure: null, ...values,
  });
}

test("a history card names where the session stands, keeps it in view while closed, and says when apply would refuse", () => {
  const report: GitArcHistoryReport = {
    phase: "paused", source: { proposals: 978, layers: 552 }, rebuilt: { proposals: 65, layers: 65 }, steps: { done: 56, total: 65 }, unplaced: [],
    paused: { step: 57, title: "biomes (17)", merging: "539be2b7", reason: null, scratchRoot: ".workbench/arc-history/t", files: ["src/Puddles.ts"] },
    layers: [], top: null, refusals: [], movedThreads: [], releasedClaims: [], uncommitted: [], undoable: false,
  };
  const paused = card("history", { intent: intent("history", { historyStep: "resolve" }), historyReport: report });
  assert.equal(paused.label, "Paused stack history");
  assert.deepEqual(paused.meta, ["978 → 65 proposals", "step 57 of 65"]);
  assert.equal(paused.style, "cardPreview");

  const refused = card("history", {
    intent: intent("history", { historyStep: "view" }),
    historyReport: { ...report, phase: "finished", paused: null, top: { differing: ["a.ts"], unexplained: ["a.ts"] } },
  });
  assert.equal(refused.label, "Stack history apply would refuse");
  assert.deepEqual(refused.meta, ["978 → 65 proposals"]);

  const applied = card("history", { intent: intent("history", { historyStep: "apply" }), historyReport: { ...report, phase: "applied", paused: null, undoable: true } });
  assert.equal(applied.label, "Applied stack history");

  // Transcripts from before reports, and calls still running, keep the step's own label.
  assert.equal(card("history", { intent: intent("history", { historyStep: "start" }) }).label, "Started stack history");
  assert.equal(card("history", { intent: intent("history", { historyStep: "apply" }), historyReport: report, outcome: "inProgress" }).history, null);
});

test("a restack card says what it dropped, stripped and folded by title, and counts those edits on its line", () => {
  const restackResult: GitArcRestackResult = {
    layers: [],
    proposals: [
      { proposalId: "upper", status: "rebased", title: "dev server" },
      { proposalId: "mapgen", replacementId: "mapgen-2", status: "replaced", stripped: ["mods/lilygen/Noise.ts"], title: "mapgen 2.16.0" },
      { proposalId: "scripts", replacementId: "scripts-2", status: "replaced", stripped: [], title: "agent scripts" },
      { proposalId: "lilygen", status: "rescinded", title: "lilygen mod" },
      { proposalId: "removal", replacementId: "mapgen-2", status: "superseded", stripped: [], title: "remove lilygen" },
      { kept: ["data/index.ts"], proposalId: "items", replacementId: "scripts-2", residualId: "items-2", status: "split", stripped: [], title: "items" },
      { kept: ["Items.ts"], proposalId: "biomes", status: "unmoved", title: "biomes" },
    ],
    releasedClaims: ["mods/lilygen/Noise.ts"],
    stackTip: null,
  };
  const restacked = card("restack", { restackResult });
  // A replaced proposal with nothing stripped (an edit elsewhere rebuilt it) gets no strip row of its own.
  assert.deepEqual(restacked.restack?.edits, [
    { kind: "drop", title: "lilygen mod" },
    { kind: "strip", paths: ["mods/lilygen/Noise.ts"], title: "mapgen 2.16.0" },
    { into: "mapgen 2.16.0", kept: [], kind: "fold", title: "remove lilygen" },
    { into: "agent scripts", kept: ["data/index.ts"], kind: "fold", title: "items" },
    { into: null, kept: ["Items.ts"], kind: "fold", title: "biomes" },
  ]);
  assert.equal(card("restack", { intent: intent("restack", { dryRun: true }), restackResult }).label, "Checked restack");
  assert.deepEqual(restacked.restack?.rebased, ["dev server"]);
  assert.equal(restacked.preview, null);
  assert.deepEqual(restacked.lineCounts?.counts.map(({ count, label }) => [label, count]),
    [["drop", 1], ["strip", 1], ["folds", 2], ["failed fold", 1], ["rebase", 1]]);
  // Only a completed restack shows edits; a failed one's failure says why.
  const failed = card("restack", { outcome: "failed", restackResult });
  assert.equal(failed.restack, null);
  assert.equal(failed.lineCounts, null);
});

test("any call in step chrome is a step, so a retry's failed start reads as one of its steps", () => {
  for (const action of ["diff", "start", "restore", "propose"] as const) {
    assert.equal(card(action, { asRunStep: true }).style, "step", action);
    assert.notEqual(card(action).style, "step", action);
  }
});

test("only unknown actions and conflicts open by themselves", () => {
  assert.equal(card("unknown").defaultOpen, true);
  for (const action of ["compare", "plan", "release", "start", "status", "unstash"] as const) {
    assert.equal(card(action).defaultOpen, false, action);
  }
  const conflicted = card("unstash", { receipt: receipt("unstash", { claimedPaths: ["src/c.ts"], conflictedPaths: ["src/c.ts"], fullScope: true }) });
  assert.equal(conflicted.defaultOpen, true);
  assert.deepEqual(conflicted.conflictedPaths, ["src/c.ts"]);
});

test("dirt stash cards name their stash, keep its files in view, and open on conflicts", () => {
  const stashed = card("stashDirt", {
    intent: intent("stashDirt", { dirtStash: "perf-a", paths: ["src/a.ts"] }),
    receipt: receipt("stash-dirt", { dirtStash: "perf-a", stashedPaths: ["src/a.ts"] }),
  });
  assert.equal(stashed.subject, "perf-a");
  assert.equal(stashed.preview?.kind === "claims" ? stashed.preview.label : null, "Stashed");
  assert.deepEqual(stashed.pathGroups.flatMap(group => group.paths), ["src/a.ts"]);
  assert.equal(stashed.defaultOpen, false);

  const restored = card("unstashDirt", {
    intent: intent("unstashDirt", { dirtStash: "perf-a" }),
    receipt: receipt("unstash-dirt", { conflictedPaths: ["src/a.ts"], dirtStash: "perf-a", restoredPaths: ["src/a.ts", "src/b.ts"] }),
  });
  assert.equal(restored.defaultOpen, true);
  assert.deepEqual(restored.conflictedPaths, ["src/a.ts"]);
  assert.deepEqual(restored.pathGroups.flatMap(group => group.paths), ["src/a.ts", "src/b.ts"]);

  const discarded = card("unstashDirt", { intent: intent("unstashDirt", { discard: true, dirtStash: "perf-a" }) });
  assert.equal(discarded.label.startsWith("Discarded"), true, "a discard does not read as a restore");
});

test("status reads keep every relevant count on the line, whatever the agent asked to expand", () => {
  const status = card("status", { statusFacts: { cleanClaims: 8, dirtyClaims: ["src/dirty.ts"], unclaimedDirt: ["src/a.ts", "src/b.ts"] } });
  assert.equal(status.preview, null);
  assert.deepEqual(status.lineCounts?.counts.map(({ count, label }) => [label, count]), [["dirty", 1], ["clean", 8], ["unclaimed dirt", 2]]);
});

test("a release counts what it actually let go and lists exactly those paths", () => {
  const released = card("release", { receipt: receipt("release", { removedClaims: ["src/one.ts", "src/two.ts", "src/three.ts"] }) });
  assert.equal(released.releasedCount, 3);
  assert.equal(released.subject, null);
  assert.deepEqual(released.pathGroups.flatMap(group => group.paths), ["src/one.ts", "src/two.ts", "src/three.ts"]);
  // A transfer names its subagent instead of counting.
  assert.equal(card("release", { intent: intent("release", { paths: ["src/a.ts"], toSubagent: "mira" }) }).releasedCount, null);
});

test("plain cards preview nothing while closed; preview cards keep their first file list in view", () => {
  assert.equal(card("plan", { receipt: receipt("plan", { fullScope: true, plannedPaths: ["src/one.ts"] }) }).preview, null);
  const restored = card("restore", { intent: intent("restore", { paths: ["src/one.ts", "src/two.ts", "src/three.ts"] }) });
  assert.equal(restored.preview?.kind, "claims");
  assert.deepEqual(restored.preview?.kind === "claims" ? restored.preview.paths : [], ["src/one.ts", "src/two.ts", "src/three.ts"]);
});

test("a claims update shows what changed rather than the whole inventory again", () => {
  const updated = card("claims", { receipt: receipt("claims", { additionalClaims: ["src/new.ts"], claimedPaths: ["src/old.ts", "src/new.ts"] }) });
  assert.deepEqual(updated.pathGroups.flatMap(group => group.paths), ["src/new.ts"]);
});

function editOutput(phase: "applied" | "ended" | "preview" | "reverted", fileCount = 1) {
  return formatGitArcEditText({
    additions: 3, blockedDirtyPaths: [], blockedPendingPaths: [], claimedCount: 0, collisions: [], conflictedPaths: [],
    deletions: 1, diffs: [], fileCount, files: [{ additions: 3, binary: false, deletions: 1, ignored: false, lines: [1], movedFrom: "src/old.ts", path: "src/new.ts" }],
    ignoredFileCount: 0, page: 1, pageCount: 1, phase, releasedCount: 0, session: "abc12345", skippedFileCount: 0, warnings: [],
  });
}

test("edit sessions name how many files they touch and preview them from the CLI output", () => {
  const edit = card("edit", { editResult: parseGitArcEditText(editOutput("applied")), intent: intent("edit", { editStep: "apply" }) });
  assert.equal(edit.subject, "1 file");
  assert.equal(edit.preview?.kind, "files");
  assert.equal(card("edit", { editResult: parseGitArcEditText(editOutput("preview", 18)) }).subject, "18 files");
});

test("only an applied edit shows change totals; previews, views, ends and reverts change nothing themselves", () => {
  const totals = (phase: Parameters<typeof editOutput>[0]) => card("edit", { editResult: parseGitArcEditText(editOutput(phase)) }).editTotals;
  assert.deepEqual(totals("applied"), { additions: 3, deletions: 1 });
  for (const phase of ["preview", "ended", "reverted"] as const) assert.equal(totals(phase), null, phase);
});

test("failures and interruptions read in their own tense", () => {
  assert.equal(card("propose", { outcome: "failed", failureReason: "nope" }).state, "failed");
  assert.equal(card("propose", { outcome: "failed", interruptedBySteer: true }).state, "interrupted");
  assert.equal(card("propose", { outcome: "failed", interruptedBySteer: true }).failure, null);
});
