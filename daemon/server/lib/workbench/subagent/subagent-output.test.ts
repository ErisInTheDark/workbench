/*
 * No production exports. Tests subagent questionnaire, approval, permission, turn and wait output, empty questionnaire responses, the lanes
 * a settle reports, which long-running calls, edit recency and lock a live list row states, and how the profile list groups profiles and which quotas it shows.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { WorkbenchComposerProfile, WorkbenchSubagentSummary, WorkbenchUserInputRequest } from "workbench-shared/types";
import { buildWorkbenchApprovalPresentation } from "../approval-presentation.ts";
import {
  countSubagentLanes,
  createEmptySubagentQuestionnaireResponse,
  renderSubagentListOutput,
  renderSubagentProfilesOutput,
  renderSubagentQuestionnaireOutput,
  renderSubagentSettleOutput,
  renderSubagentTurnOutput,
  renderSubagentWaitResultOutput,
} from "./subagent-output.ts";

const questionnaire: WorkbenchUserInputRequest = {
  id: "request-1",
  questions: [{
    allowOther: true,
    header: "Direction",
    id: "direction",
    isSecret: false,
    options: [
      { description: "Keep the current route.", label: "Continue" },
      { description: "Stop this branch.", label: "Stop" },
    ],
    question: "What should happen next?",
  }],
  submitLabel: "Send",
  summary: "Choose a direction.",
  title: "Direction needed",
};

function thread(items: Turn["items"]): { turns: Turn[] } {
  return { turns: [{
    id: "turn", items, status: "completed", itemsView: "full",
    error: null, startedAt: null, completedAt: null, durationMs: null,
  }] };
}

test("renders only trailing commentary before a questionnaire", () => {
  const output = renderSubagentQuestionnaireOutput(thread([
    { id: "old", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "Old commentary", type: "agentMessage" },
    { clientId: null, content: [], id: "user", type: "userMessage" },
    { id: "new-1", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "First trailing note", type: "agentMessage" },
    { id: "new-2", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "Second trailing note", type: "agentMessage" },
  ]), questionnaire);

  assert.doesNotMatch(output, /Old commentary/u);
  assert.match(output, /^First trailing note\n\nSecond trailing note/u);
  assert.match(output, /Direction\nWhat should happen next\?\n1\. Continue — Keep the current route\./u);
});

test("gives a parent what a child's approval asks and the choices it really has", () => {
  const longCommand = `git checkout -- ${"std/ts/restrictions.dx ".repeat(30)}end-of-command`;
  const command = renderSubagentQuestionnaireOutput(thread([]), buildWorkbenchApprovalPresentation({
    id: "approval-command",
    allowSession: true,
    subject: {
      kind: "command", command: longCommand, commandActions: [], cwd: "C:/git/app", justification: "Restore one file",
      networkTarget: "example.com", rememberable: true,
    },
  }));
  assert.ok(command.includes(longCommand));
  for (const fact of ["C:/git/app", "Restore one file", "example.com"]) assert.ok(command.includes(fact), fact);

  const patch = renderSubagentQuestionnaireOutput(thread([]), buildWorkbenchApprovalPresentation({
    id: "approval-patch",
    allowSession: false,
    subject: { kind: "patch", reason: "Fix the rule", grantRoot: null, paths: ["std/ts/restrictions.dx"] },
  }));
  assert.ok(patch.includes("std/ts/restrictions.dx"));

  const paths = Array.from({ length: 12 }, (_, index) => `/etc/nixos/mods/file-${index}.nix`);
  const widePatch = renderSubagentQuestionnaireOutput(thread([]), buildWorkbenchApprovalPresentation({
    id: "approval-wide-patch", allowSession: false, subject: { kind: "patch", reason: "Split the module", grantRoot: null, paths },
  }));
  for (const path of paths) assert.ok(widePatch.includes(path), path);
  const claims = renderSubagentQuestionnaireOutput(thread([]), buildWorkbenchApprovalPresentation({
    id: "approval-claims", allowSession: false, subject: { kind: "claims", reason: "Split the module", paths },
  }));
  for (const path of paths) assert.ok(claims.includes(path), path);

  for (const output of [command, patch, widePatch, claims]) {
    assert.match(output, /forward/u);
    assert.match(output, /deny/u);
    assert.doesNotMatch(output, /Allow once|Allow for session|Decline/u);
  }
});

test("renders final output and creates an explicitly empty response", () => {
  assert.equal(renderSubagentTurnOutput(thread([
    { id: "commentary", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "Working", type: "agentMessage" },
    { id: "final", memoryCitation: null, delivery: null, questions: null, phase: "final_answer", text: "Finished", type: "agentMessage" },
  ]), null), "Finished");
  assert.deepEqual(createEmptySubagentQuestionnaireResponse(questionnaire), {
    answers: { direction: { answers: [] } },
  });
});

test("leads with the thread error or interruption instead of empty output", () => {
  const partial = { id: "partial", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "Halfway", type: "agentMessage" } as const;
  const turnId = WorkbenchTurnIdSchema.parse("turn");
  const failed = { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "Selected model is at capacity." } as const;
  assert.equal(renderSubagentTurnOutput(thread([]), failed), "Thread error: Selected model is at capacity.");
  assert.equal(renderSubagentTurnOutput(thread([partial]), failed), "Thread error: Selected model is at capacity.\n\nHalfway");
  assert.match(renderSubagentTurnOutput(thread([partial]), { kind: "needsAttention", reason: "interrupted", settled: false, turnId }), /^Turn was interrupted\.[^]*\n\nHalfway$/u);
  assert.match(renderSubagentTurnOutput(thread([]), { ...failed, resumeAt: 5_000 }), /^Thread error: Selected model is at capacity\. .*resumes/u);
  assert.equal(renderSubagentTurnOutput(thread([partial]), null), "Halfway");
});

test("gives a parent what a child's permission request asks and the forward/deny route, never its answer options", () => {
  const output = renderSubagentQuestionnaireOutput(thread([]), {
    id: "permission", title: "MCP event", summary: "", submitLabel: "Send",
    permission: {
      kind: "mcpSubscription", server: "wb", event: "timer", description: "Ticks.", arguments: "{\"everyMinutes\":20}", maxPerHour: 4,
    },
    questions: [{
      id: "decision", header: "MCP event", question: "Resume my queue every 20 minutes.", isSecret: false, allowOther: false,
      options: [{ label: "Approve", description: "" }, { label: "Always allow", description: "" }, { label: "Deny", description: "" }],
    }],
  });
  for (const fact of ["wb/timer", "{\"everyMinutes\":20}", "4 an hour", "Resume my queue every 20 minutes.", "forward", "deny"]) {
    assert.ok(output.includes(fact), fact);
  }
  assert.doesNotMatch(output, /Always allow|Approve/u, "the parent cannot answer it, so its options are not offered");
});

test("lanes count working children per profile, most first, name the ones waiting on an answer, then the other unsettled ones", () => {
  const child = (name: string, profileName: string, kind: "working" | "completed" | "waiting" | null): WorkbenchSubagentSummary => ({
    createdAt: 1, cwd: ".", directSubagentIndex: 0, name, parentThreadId: WorkbenchThreadIdSchema.parse("parent"),
    profileId: profileName, profileName, projectId: testProjectIds.project, threadId: WorkbenchThreadIdSchema.parse(name), title: name,
    updatedAt: 1, activityStatus: "unknown", lastActivityAt: 1,
    ...kind === "working" ? { lifecycle: { kind: "working", settled: false } as never }
      : kind === "waiting" ? { lifecycle: { kind: "needsAttention", reason: "pendingInput", settled: false, requestKey: "k" } as never }
      : kind === "completed" ? { lifecycle: { kind: "completed", reason: "providerInactive", settled: false } } : {},
  });
  const lanes = countSubagentLanes([
    child("Posy", "Opus", "working"), child("Hazel", "ds41f", "working"), child("Clover", "ds41f", "working"),
    child("Basil", "", "working"), child("Aspen", "ds41f", "completed"), child("Lost", "ds41f", null), child("Lovage", "haiku", "waiting"),
  ]);
  assert.deepEqual(lanes, {
    working: [{ profile: "ds41f", count: 2 }, { profile: "Opus", count: 1 }, { profile: "unnamed profile", count: 1 }],
    waiting: ["Lovage"],
    idle: ["Aspen", "Lost"],
  });
  const receipt = renderSubagentSettleOutput({ settled: [{ name: "Yuzu", threadId: "child-1" }], blocked: [], lanes });
  for (const fact of ["Yuzu", "2 ds41f", "1 Opus", "Aspen", "Lost"]) assert.ok(receipt.includes(fact), fact);
  assert.match(receipt, /Waiting on your answer: Lovage\./u);
  assert.doesNotMatch(receipt, /Not working, unsettled: [^\n]*Lovage/u, "a waiting child never reads as idle");
  assert.match(renderSubagentSettleOutput({ settled: [], blocked: [], lanes: { unreadable: "daemon offline" } }), /daemon offline/u);
});

test("the live list names only calls running two minutes or more, by item, and says once how to inspect them", () => {
  const now = 1_000_000;
  const longCommand = `pnpm test -- ${"daemon/server/some/very/long/path.test.ts ".repeat(20)}`;
  const child = (name: string, runningCalls: Array<{ itemId: string; kind: "shell" | "tool"; label: string; since: number }>): WorkbenchSubagentSummary => ({
    createdAt: 1, cwd: ".", directSubagentIndex: 0, name, parentThreadId: WorkbenchThreadIdSchema.parse("parent"),
    profileId: "p", profileName: "p", projectId: testProjectIds.project, threadId: WorkbenchThreadIdSchema.parse(name), title: name,
    updatedAt: 1, activityStatus: "active", lastActivityAt: 1, lifecycle: { kind: "working", settled: false } as never,
    activity: { kind: "reported", lastEditAt: null, runningCalls },
  });
  const output = renderSubagentListOutput([
    child("Posy", [{ itemId: "item-shell", kind: "shell", label: longCommand, since: now - 6 * 60_000 }]),
    child("Hazel", [
      { itemId: "item-fresh", kind: "shell", label: "pnpm typecheck", since: now - 30_000 },
      { itemId: "item-wait", kind: "tool", label: "git_arc_wait", since: now - 3 * 60_000 },
    ]),
  ], false, null, { now, formatTool: id => `[${id}]` });
  for (const fact of ["item-shell", "item-wait", "git_arc_wait", longCommand.slice(0, 64)]) assert.ok(output.includes(fact), fact);
  assert.ok(!output.includes(longCommand), "a long command is never repeated whole");
  assert.ok(!output.includes("item-fresh"), "a call under two minutes is ordinary work");
  assert.equal(output.split("[transcript_show]").length - 1, 1, "the inspection hint appears once, not per call");
  const idle = renderSubagentListOutput([child("Basil", [])], false, null, { now, formatTool: id => `[${id}]` });
  assert.ok(!idle.includes("[transcript_show]"));
  assert.ok(!idle.includes("Running over 2m"), "nothing running long is not worth a line");
});

test("the live list names edit recency only while a child works or needs attention, and control only when forwarded", () => {
  const now = 1_000_000;
  const child = (name: string, lifecycle: WorkbenchSubagentSummary["lifecycle"], forwarded = false): WorkbenchSubagentSummary => ({
    createdAt: 1, cwd: ".", directSubagentIndex: 0, name, parentThreadId: WorkbenchThreadIdSchema.parse("parent"),
    profileId: "p", profileName: "p", projectId: testProjectIds.project, threadId: WorkbenchThreadIdSchema.parse(name), title: name,
    updatedAt: 1, activityStatus: "inactive", lastActivityAt: 1, lifecycle, forwarded,
    activity: { kind: "reported", lastEditAt: now - 5_000, runningCalls: [] },
  });
  const rows = renderSubagentListOutput([
    child("Posy", { kind: "working", settled: false } as never),
    child("Hazel", { kind: "needsAttention", reason: "noActiveTurn", settled: false }, true),
    child("Aspen", { kind: "completed", reason: "providerInactive", settled: false }),
    child("Lost", { kind: "stopped", reason: "userMarkedStopped", settled: false }),
  ], false, null, { now, formatTool: id => `[${id}]` }).split("\n\n");
  const row = (name: string) => rows.find(entry => entry.startsWith(`Name: ${name}\n`)) ?? "";
  for (const name of ["Posy", "Hazel"]) assert.match(row(name), /Last edit: /u, name);
  for (const name of ["Aspen", "Lost"]) assert.doesNotMatch(row(name), /Last edit/u, name);
  assert.match(row("Hazel"), /Control: Forwarded/u);
  assert.doesNotMatch(row("Posy"), /Control/u, "parent control is the default, so it is never stated");
});

const listedProfile = (id: string, description?: string): WorkbenchComposerProfile => ({
  agentPath: null, createdAt: 1, harness: "codex", id, model: "gpt-5.6", name: id, reasoningEffort: null, serviceTier: null, updatedAt: 1,
  ...(description ? { description } : {}),
});
const profileBlocks = (output: string) => output.trimEnd().split("\n\n");

test("the profile list leads with described profiles and keeps the user's own apart with all, unless none is described", () => {
  const library = [listedProfile("own-a"), listedProfile("worker", "use for small edits"), listedProfile("own-b")];

  const mixed = profileBlocks(renderSubagentProfilesOutput(library, null, { all: true }));
  assert.equal(mixed.length, 2);
  assert.match(mixed[0]!, /worker[\s\S]*use for small edits/u);
  assert.doesNotMatch(mixed[0]!, /own-/u);
  assert.match(mixed[1]!, /own-a[\s\S]*own-b/u);
  assert.doesNotMatch(mixed[1]!, /worker/u);

  const hidden = renderSubagentProfilesOutput(library);
  assert.match(hidden, /worker/u);
  assert.doesNotMatch(hidden, /own-/u, "the user's own profiles show only with all");
  assert.match(hidden, /\ball\b/u, "hidden own profiles say how to list them");

  const undescribed = profileBlocks(renderSubagentProfilesOutput([listedProfile("own-a"), listedProfile("own-b")]));
  assert.equal(undescribed.length, 1);
  assert.equal(undescribed[0]!.split("\n")[0], mixed[0]!.split("\n")[0]);
  assert.match(undescribed[0]!, /own-a[\s\S]*own-b/u);

  assert.doesNotMatch(renderSubagentProfilesOutput([]), /profileId/u);
});

test("the profile list shows usage only for quotas a shown profile spends", () => {
  const library = [{ ...listedProfile("worker", "use for small edits"), harness: "claude" as const }, listedProfile("own-a")];
  const usage = {
    sources: ["claude", "codex"].map(key => ({ key, stale: false, capped: false, windows: [] })),
    sourceByProfile: { worker: "claude", "own-a": "codex" },
  };
  const hidden = renderSubagentProfilesOutput(library, usage);
  assert.match(hidden, /^## claude$/mu);
  assert.doesNotMatch(hidden, /^## codex$/mu, "a quota only hidden profiles spend is not shown");
  assert.match(renderSubagentProfilesOutput(library, usage, { all: true }), /^## codex$/mu);
});

test("identifies multiplexed wait results while preserving singular output", () => {
  assert.equal(renderSubagentWaitResultOutput({
    multiplexed: false,
    name: "Momo",
    outcome: "finished",
    output: "Finished",
    threadId: "child-1",
  }), "Finished");
  assert.equal(renderSubagentWaitResultOutput({
    multiplexed: true,
    name: "Momo",
    outcome: "needs-interaction",
    output: "Choose a direction.",
    threadId: "child-1",
  }), "Subagent Momo (child-1) needs interaction.\n\nChoose a direction.");
  assert.equal(renderSubagentWaitResultOutput({
    multiplexed: true,
    name: "Yuzu",
    outcome: "finished",
    output: "",
    threadId: "child-2",
  }), "Subagent Yuzu (child-2) finished its current turn.");
});
