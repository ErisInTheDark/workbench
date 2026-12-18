/*
 * Exports: none. Protect stack history sessions: plans reshape the own stack in memory with the top tree unchanged,
 * conflicts pause in scratch files and resume, defer and partitions finish without pausing, pinned proposals keep their
 * own change, rewinds and replans reuse what is unchanged, remembered resolutions reapply visibly, stale stacks and
 * changed threads refuse, undo restores exactly, and the worktree is never touched.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, test } from "node:test";

import { gitArcHistoryApplyRefuses, type GitArcHistoryPlan, type GitArcHistoryReport } from "workbench-shared/workbench/git/git-arc-history";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import operationUsage from "../../operation-usage";
import { STACK_EDITOR_FIXTURE, type StackEditorFixtureState } from "./GitArcControllerTestFixtures";
import GitArcHistorySession, { type GitArcHistoryOperation } from "./GitArcHistorySession";
import GitArcRegistry from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitTestFixtureCache, { type GitTestFixtureCopy } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const fixtures = new GitTestFixtureCache();
const copies: Array<GitTestFixtureCopy<StackEditorFixtureState>> = [];
after(async () => { await Promise.all(copies.map(async copy => await copy.dispose())); });

const SPAN_FILES = ["doc.txt", "extra.txt", "middle.txt", "source.txt", "span.txt", "target.txt"];
const LEDGER_FILES = ["shared.txt", "first.txt", "second.txt", "third.txt"];

async function branch<Key extends "spanDown" | "ledger" | "moved" | "swap">(key: Key) {
  const copy = await fixtures.copy(STACK_EDITOR_FIXTURE);
  copies.push(copy);
  const state = copy.state[key] as StackEditorFixtureState[Key];
  const cwd = path.join(copy.bundleRoot, state.root);
  const repository = await WorkbenchGitRepository.open(cwd);
  const session = new GitArcHistorySession(repository, "owner");
  const run = async (request: Exclude<GitArcHistoryOperation, { operation: "diff" }>) => {
    const report = await session.run(request);
    assert.ok(typeof report !== "string");
    return report;
  };
  const diff = async (proposal: string) => String(await session.run({ operation: "diff", proposal }));
  const stackTip = async () => (await new GitArcRegistry(repository).find({ threadId: "owner" }))?.stackTip ?? null;
  const shape = async () => {
    const chain = await new GitArcStackController(repository).readChain(await stackTip());
    return chain.map(({ layer }) => ({ title: layer.title, proposals: (layer.proposals ?? []).map(({ title }) => title) }));
  };
  const tipFiles = async (files: string[]) => {
    const read = await repository.readTreeFiles((await stackTip())!, files);
    return Object.fromEntries(files.map(file => [file, read.get(file)?.bytes.toString("utf8") ?? null]));
  };
  const worktree = async (files: string[]) => Object.fromEntries(await Promise.all(files.map(async file => (
    [file, await fs.readFile(path.join(cwd, file), "utf8").catch(() => null)] as const
  ))));
  const scratch = (file: string) => path.join(cwd, ".workbench", "arc-history", "owner", ...file.split("/"));
  const status = async (proposalId: string) => (await new GitCheckpointStore(repository).readProposal("owner", proposalId)).metadata.status;
  return { cwd, diff, repository, run, scratch, shape, stackTip, state, status, tipFiles, worktree };
}

/** Each rebuilt proposal's notes, as `<number>. <title>: <note>`. */
function notes(report: GitArcHistoryReport) {
  return report.layers.flatMap(layer => layer.proposals.flatMap(({ notes: list, number, title }) => list.map(note => `${number}. ${title}: ${note}`)));
}

const IDENTICAL_TOP = { differing: [], unexplained: [] };

/** The span stack with `source` moved beneath `middle`, whose line 2 its line 3 edit sits against. */
function sourceBelowMiddle(state: StackEditorFixtureState["spanDown"], onConflict: GitArcHistoryPlan["onConflict"]): GitArcHistoryPlan {
  return {
    onConflict, pinned: [], drop: [],
    layers: [
      { title: "one", proposals: [{ from: [state.target], title: "target", description: "" }, { from: [state.sibling], title: "sibling", description: "" }] },
      { title: "source first", proposals: [{ from: [state.source], title: "source", description: "" }] },
      { title: "two", proposals: [{ from: [state.middle], title: "middle", description: "" }] },
      { title: "four", proposals: [{ from: [state.extra], title: "extra", description: "" }] },
    ],
  };
}

test("a reorder pauses on conflicts in scratch files, resumes after resolving, applies with the top tree unchanged, and undoes", async () => {
  const { cwd, run, scratch, shape, stackTip, state, status, tipFiles, worktree } = await branch("spanDown");
  const [shapeBefore, tipBefore, tipCommitBefore, worktreeBefore] = [await shape(), await tipFiles(SPAN_FILES), await stackTip(), await worktree(SPAN_FILES)];

  const started = await run({ operation: "start", plan: sourceBelowMiddle(state, "pause"), from: null });
  assert.equal(started.phase, "paused");
  assert.equal(started.paused?.step, 3);
  assert.deepEqual(started.paused?.files, ["span.txt"]);
  assert.equal(started.paused?.scratchRoot, ".workbench/arc-history/owner");
  const first = await fs.readFile(scratch("span.txt"), "utf8");
  assert.match(first, /^<{7}/mu);
  await assert.rejects(run({ operation: "resolve", strategies: [], forget: [] }), /Conflict markers remain/u);
  await fs.writeFile(scratch("span.txt"), "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9\n");
  const second = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.equal(second.paused?.step, 4, "middle's line 2 now sits against the moved line 3");
  await fs.writeFile(scratch("span.txt"), "1 t\n2 m\n3 s\n4\n5\n6 s\n7\n8\n9\n");
  const done = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.equal(done.phase, "finished");
  assert.deepEqual(done.top, IDENTICAL_TOP);
  assert.deepEqual(done.refusals, []);
  assert.deepEqual(await worktree(SPAN_FILES), worktreeBefore, "the session never touches the worktree");
  assert.equal(await stackTip(), tipCommitBefore, "nothing lands before apply");

  const applied = await run({ operation: "apply" });
  assert.equal(applied.phase, "applied");
  assert.deepEqual(applied.rebuilt, { proposals: 5, layers: 4 });
  assert.ok(applied.undoable);
  assert.deepEqual((await shape()).map(({ title }) => title), ["one", "source first", "two", "four"]);
  assert.deepEqual(await tipFiles(SPAN_FILES), tipBefore);
  assert.deepEqual(await worktree(SPAN_FILES), worktreeBefore);
  assert.equal(await status(state.target), "proposed", "an unchanged proposal keeps its id");

  await run({ operation: "undo" });
  assert.equal(await stackTip(), tipCommitBefore);
  assert.deepEqual(await shape(), shapeBefore);
  assert.equal(await status(state.source), "proposed");
  assert.deepEqual(await worktree(SPAN_FILES), worktreeBefore);
  await fs.access(path.join(cwd, ".workbench", "arc-history", ".gitignore"));
});

test("a resolution that changes the stacked result is refused at apply", async () => {
  const { run, scratch, state } = await branch("spanDown");
  await run({ operation: "start", plan: sourceBelowMiddle(state, "pause"), from: null });
  await fs.writeFile(scratch("span.txt"), "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9\n");
  await run({ operation: "resolve", strategies: [], forget: [] });
  // Dropping middle's line 2 here leaves the final span.txt short of what the stack holds.
  await fs.writeFile(scratch("span.txt"), "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9\n");
  const refused = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.deepEqual(refused.top?.unexplained, ["span.txt"]);
  assert.ok(gitArcHistoryApplyRefuses(refused));
  await assert.rejects(run({ operation: "apply" }), /which no dropped proposal explains/u);
});

test("defer finishes the same reorder without pausing, carrying overlapping hunks and keeping the top tree", async () => {
  const { run, state, tipFiles } = await branch("spanDown");
  const tipBefore = await tipFiles(SPAN_FILES);
  const view = await run({ operation: "start", plan: sourceBelowMiddle(state, "defer"), from: null });
  assert.equal(view.phase, "finished");
  assert.ok(notes(view).includes("3. source: carries overlapping hunks of span.txt onward"));
  assert.deepEqual(view.top, IDENTICAL_TOP);
  await run({ operation: "apply" });
  assert.deepEqual(await tipFiles(SPAN_FILES), tipBefore);
});

test("a conflict-free plan keeps the top even when a deletion moves before the creation it undoes", async () => {
  const { repository, run, stackTip, state } = await branch("moved");
  const target = state.target;
  const move = (await new GitArcStackController(repository).readChain(await stackTip()))[1]!.layer.proposalIds[0]!;
  // The move deletes old/ before target creates it, which merges cleanly as a no-op; target must absorb old/'s end state.
  const view = await run({
    operation: "start", from: null,
    plan: {
      onConflict: "defer", pinned: [], drop: [],
      layers: [
        { title: "move first", proposals: [{ from: [move], title: "move", description: "" }] },
        { title: "target", proposals: [{ from: [target], title: "target", description: "" }] },
        { title: "source", proposals: [{ from: [state.source], title: "source", description: "" }] },
      ],
    },
  });
  assert.deepEqual(view.top, IDENTICAL_TOP);
});

test("a conflict-free plan keeps the top when a reorder puts a file where a folder of the same name already is", async () => {
  const { run, state, stackTip } = await branch("swap");
  const tipBefore = await stackTip();
  const view = await run({
    operation: "start", from: null,
    plan: {
      onConflict: "defer", pinned: [], drop: [],
      layers: [
        { title: "folder", proposals: [{ from: [state.folder], title: "folder", description: "" }] },
        { title: "file", proposals: [{ from: [state.file], title: "file", description: "" }] },
      ],
    },
  });
  assert.deepEqual(view.top, IDENTICAL_TOP);
  // The folder now comes last and absorbs the file's whole change, so "file" would land as an empty proposal and strand
  // its source; apply refuses and names it instead.
  assert.match(view.refusals.join("\n"), /"file" \(planned proposal 2\) rebuilds empty/u);
  await assert.rejects(run({ operation: "apply" }), /rebuilds empty/u);
  assert.equal(await stackTip(), tipBefore);
});

test("a rewind holds before its step, keeps earlier steps, and the remembered resolution reapplies visibly", async () => {
  const { run, scratch, state } = await branch("spanDown");
  await run({ operation: "start", plan: sourceBelowMiddle(state, "pause"), from: null });
  await fs.writeFile(scratch("span.txt"), "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9\n");
  await run({ operation: "resolve", strategies: [], forget: [] });
  await fs.writeFile(scratch("span.txt"), "1 t\n2 m\n3 s\n4\n5\n6 s\n7\n8\n9\n");
  await run({ operation: "resolve", strategies: [], forget: [] });

  const held = await run({ operation: "rewind", step: 3 });
  assert.equal(held.phase, "held");
  assert.deepEqual(held.steps, { done: 2, total: 5 });
  assert.equal(held.paused?.step, 3);
  const resumed = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.equal(resumed.phase, "finished");
  assert.ok(notes(resumed).some(note => note.endsWith("reused your resolution of span.txt")));

  // Only the last layer's title changes, so every step is reused and nothing merges again.
  const plan = sourceBelowMiddle(state, "pause");
  plan.layers[3]!.title = "four renamed";
  const { usage, completion } = operationUsage.track("replan", async () => await run({ operation: "replan", plan }));
  assert.equal((await completion).layers[3]?.title, "four renamed");
  assert.equal(usage.spawns["merge-tree"] ?? 0, 0);

  // A hand resolution outranks the plan's strategy: under defer the same merge reuses it instead of carrying or pausing.
  const deferred = await run({ operation: "replan", plan: sourceBelowMiddle(state, "defer") });
  assert.equal(deferred.phase, "finished");
  assert.ok(notes(deferred).some(note => note.endsWith("reused your resolution of span.txt")));
  assert.ok(!notes(deferred).some(note => note.includes("carries overlapping hunks of span.txt")));
});

test("plans that do not fit the range are refused with every problem listed", async () => {
  const { run, state } = await branch("ledger");
  await assert.rejects(run({
    operation: "start", from: null,
    plan: {
      onConflict: "pause", pinned: [], drop: [state.only],
      layers: [{ title: "one", proposals: [{ from: [state.first, state.only], title: "both", description: "" }, { from: [state.first], title: "again", description: "" }] }],
    },
  }), (error) => {
    assert.ok(error instanceof GitArcRejectionError);
    for (const expected of [`${state.only} is both placed and dropped`, `${state.first} is placed twice`, `unplaced`, state.second, state.third]) {
      assert.ok(error.message.includes(expected), expected);
    }
    return true;
  });
});

test("hoisting a paused file carries only its overlapping hunks to the first proposal touching it", async () => {
  const { diff, run, state, tipFiles } = await branch("spanDown");
  const tipBefore = await tipFiles(SPAN_FILES);
  await run({ operation: "start", plan: sourceBelowMiddle(state, "pause"), from: null });
  const view = await run({ operation: "resolve", strategies: [{ path: "span.txt", strategy: "hoist" }], forget: [] });
  assert.equal(view.phase, "finished");
  assert.ok(notes(view).includes("1. target: takes overlapping hunks of span.txt hoisted from later proposals"));
  // Middle's line 2 sits against source's line 3, so only it moves down to target; source and extra keep their own lines.
  assert.match(await diff("1"), /^\+2 m$/mu);
  assert.match(await diff("3"), /^\+6 s$/mu);
  assert.match(await diff("5"), /^\+9 x$/mu);
  await run({ operation: "apply" });
  assert.deepEqual(await tipFiles(SPAN_FILES), tipBefore);
});

test("hoisting a whole file moves its entire change to the first proposal touching it", async () => {
  const { diff, run, state, tipFiles } = await branch("spanDown");
  const tipBefore = await tipFiles(SPAN_FILES);
  await run({ operation: "start", plan: sourceBelowMiddle(state, "pause"), from: null });
  const view = await run({ operation: "resolve", strategies: [{ path: "span.txt", strategy: "hoist-whole" }], forget: [] });
  assert.equal(view.phase, "finished");
  assert.ok(notes(view).some(note => note.startsWith("1. target: writes the final span.txt")));
  assert.doesNotMatch(await diff("5"), /span\.txt/u);
  await run({ operation: "apply" });
  assert.deepEqual(await tipFiles(SPAN_FILES), tipBefore);
});

test("a proposal splits into parts by paths, and parts that overlap or leave files out are refused", async () => {
  const { run, shape, state } = await branch("ledger");
  const layers = (parts: string[][]) => [
    { title: "first files", proposals: [{ from: [state.first], paths: parts[0]!, title: "first file", description: "" }] },
    { title: "first shared", proposals: [{ from: [state.first], paths: parts[1]!, title: "first shared", description: "" }] },
    { title: "rest", proposals: [{ from: "rest" as const, title: "rest", description: "" }] },
  ];
  await assert.rejects(run({ operation: "start", from: null, plan: { onConflict: "pause", pinned: [], drop: [], layers: layers([["first.txt"], ["first.txt"]]) } }),
    (error) => error instanceof Error && error.message.includes("covered by two of its parts") && error.message.includes("leave shared.txt unplaced"));
  await run({ operation: "start", from: null, plan: { onConflict: "pause", pinned: [], drop: [], layers: layers([["first.txt"], ["shared.txt"]]) } });
  await run({ operation: "apply" });
  assert.deepEqual((await shape()).map(({ proposals }) => proposals), [["first file"], ["first shared"], ["rest"]]);
});

test("a partition takes a file family from the old top without merging, and rest collects the unplaced", async () => {
  const { run, shape, state, tipFiles, worktree } = await branch("ledger");
  const [tipBefore, worktreeBefore] = [await tipFiles(LEDGER_FILES), await worktree(LEDGER_FILES)];
  const { usage, completion } = operationUsage.track("partition", async () => await run({
    operation: "start", from: null,
    plan: {
      onConflict: "pause", pinned: [], drop: [],
      layers: [
        { title: "shared", proposals: [{ from: "*", paths: ["shared.txt"], title: "shared", description: "" }] },
        { title: "files", proposals: [{ from: [state.first], title: "first", description: "" }, { from: "rest", title: "the rest", description: "" }] },
      ],
    },
  }));
  const view = await completion;
  assert.equal(view.unplaced.length, 3);
  assert.deepEqual(view.top, IDENTICAL_TOP);
  assert.equal(usage.spawns["merge-tree"] ?? 0, 0);
  await run({ operation: "apply" });
  assert.deepEqual(await shape(), [{ title: "shared", proposals: ["shared"] }, { title: "files", proposals: ["first", "the rest"] }]);
  assert.deepEqual(await tipFiles(LEDGER_FILES), tipBefore);
  assert.deepEqual(await worktree(LEDGER_FILES), worktreeBefore);
});

test("a pinned proposal keeps exactly its own change: a conflict on it pauses with the reason instead of deferring", async () => {
  const { run, state } = await branch("ledger");
  const view = await run({
    operation: "start", from: null,
    plan: {
      onConflict: "defer", pinned: [state.second], drop: [],
      layers: [
        { title: "second", proposals: [{ from: [state.second], title: "second", description: "" }] },
        { title: "first", proposals: [{ from: [state.first], title: "first", description: "" }] },
        { title: "third", proposals: [{ from: [state.third], title: "third", description: "" }] },
        { title: "only", proposals: [{ from: [state.only], title: "only", description: "" }] },
      ],
    },
  });
  // Moved first, second's line 1 edit meets the base's original line; deferring would change what "second" holds.
  assert.equal(view.paused?.step, 1);
  assert.match(view.paused?.reason ?? "", /pinned "second" conflicts on shared\.txt/u);
});

test("a pinned last toucher keeps its own change: no earlier proposal writes the file's end state", async () => {
  const { diff, run, state } = await branch("ledger");
  const view = await run({
    operation: "start", from: null,
    plan: {
      onConflict: "defer", pinned: [state.only], drop: [],
      layers: (["first", "second", "third", "only"] as const).map(name => ({ title: name, proposals: [{ from: [state[name]], title: name, description: "" }] })),
    },
  });
  assert.equal(view.phase, "finished");
  assert.deepEqual(view.refusals, []);
  assert.deepEqual(view.top, IDENTICAL_TOP);
  assert.match(await diff("3"), /^\+3$/mu, "third holds its own line, not only's");
  assert.match(await diff("4"), /^-3\n\+4$/mu);
});

/** The span stack without `dropped`, every other proposal in its own layer. */
function spanWithout(state: StackEditorFixtureState["spanDown"], dropped: "sibling" | "middle"): GitArcHistoryPlan {
  const kept = (["target", "sibling", "middle", "source", "extra"] as const).filter(name => name !== dropped);
  return {
    onConflict: "defer", pinned: [], drop: [state[dropped]],
    layers: kept.map(name => ({ title: name, proposals: [{ from: [state[name]], title: name, description: "" }] })),
  };
}

test("a drop removes only its own hunks from a file a later proposal also changes", async () => {
  const { run, state, tipFiles } = await branch("spanDown");
  const view = await run({ operation: "start", from: null, plan: spanWithout(state, "sibling") });
  assert.equal(view.phase, "finished");
  assert.deepEqual(view.top, { differing: ["doc.txt"], unexplained: [] });
  await run({ operation: "apply" });
  assert.deepEqual(await tipFiles(["doc.txt"]), { "doc.txt": "intro\n1\n2\n3\n4\n5\n6\n7 src\noutro\n" });
});

test("a drop whose hunks later proposals edited against pauses at the last toucher to remove them by hand", async () => {
  const { run, scratch, state, tipFiles } = await branch("spanDown");
  const paused = await run({ operation: "start", from: null, plan: spanWithout(state, "middle") });
  assert.equal(paused.phase, "paused");
  assert.equal(paused.paused?.title, "extra");
  assert.deepEqual(paused.paused?.files, ["span.txt"]);
  assert.match(await fs.readFile(scratch("span.txt"), "utf8"), /^<{7}/mu);
  await fs.writeFile(scratch("span.txt"), "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9 x\n");
  const done = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.equal(done.phase, "finished");
  assert.deepEqual(done.top, { differing: ["middle.txt", "span.txt"], unexplained: [] });
  await run({ operation: "apply" });
  assert.deepEqual(await tipFiles(["span.txt"]), { "span.txt": "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9 x\n" });
});

test("a replan that pins a later toucher of a hoisted file pauses with the reason instead of hoisting past the pin", async () => {
  const { run, state } = await branch("spanDown");
  await run({ operation: "start", plan: sourceBelowMiddle(state, "pause"), from: null });
  assert.equal((await run({ operation: "resolve", strategies: [{ path: "span.txt", strategy: "hoist" }], forget: [] })).phase, "finished");
  const view = await run({ operation: "replan", plan: { ...sourceBelowMiddle(state, "pause"), pinned: [state.extra] } });
  assert.equal(view.phase, "paused");
  assert.match(view.paused?.reason ?? "", /pinned "extra" changes span\.txt after where hoisting would put it/u);
});

test("a proposal an applied rewrite folded away comes back exactly from its superseded original", async () => {
  const { diff, repository, run, scratch, stackTip, state, status, tipFiles } = await branch("spanDown");
  const tipBefore = await tipFiles(SPAN_FILES);
  const one = { title: "one", proposals: [{ from: [state.target], title: "target", description: "" }, { from: [state.sibling], title: "sibling", description: "" }] };
  await run({ operation: "start", from: null, plan: {
    onConflict: "defer", pinned: [], drop: [],
    layers: [one, { title: "two", proposals: [{ from: [state.middle, state.source], title: "middle and source", description: "" }] }, { title: "four", proposals: [{ from: [state.extra], title: "extra", description: "" }] }],
  } });
  await run({ operation: "apply" });
  assert.equal(await status(state.source), "superseded");
  const ids = (await new GitArcStackController(repository).readChain(await stackTip())).map(({ layer }) => layer.proposalIds);
  const squashed = ids[1]![0]!;

  let view = await run({ operation: "start", from: null, plan: {
    onConflict: "pause", pinned: [state.source], drop: [],
    layers: [
      { title: "one", proposals: [{ from: [state.target], title: "target", description: "" }, { from: [state.sibling], title: "sibling", description: "" }] },
      { title: "source back", proposals: [{ from: [state.source], title: "source", description: "" }] },
      { title: "two", proposals: [{ from: [squashed], title: "middle", description: "" }] },
      { title: "four", proposals: [{ from: [ids[2]![0]!], title: "extra", description: "" }] },
    ],
  } });
  // Moved beneath middle, source's line 3 meets the original line 2, then the squash's lines meet source's: resolved by hand.
  const resolutions = new Map([[3, "1 t\n2\n3 s\n4\n5\n6 s\n7\n8\n9\n"], [4, "1 t\n2 m\n3 s\n4\n5\n6 s\n7\n8\n9\n"]]);
  while (view.phase === "paused") {
    await fs.writeFile(scratch("span.txt"), resolutions.get(view.paused!.step)!);
    view = await run({ operation: "resolve", strategies: [], forget: [] });
  }
  assert.equal(view.phase, "finished");
  assert.deepEqual(view.top, IDENTICAL_TOP);
  assert.deepEqual(view.refusals, []);
  assert.match(await diff("3"), /^\+6 s$/mu, "the revived proposal holds its own change again");
  assert.doesNotMatch(await diff("4"), /^\+6 s$/mu, "the squashed proposal no longer carries it");
  await run({ operation: "apply" });
  assert.deepEqual(await tipFiles(SPAN_FILES), tipBefore);
});

test("a whole single-source proposal without a description keeps its source's, and a squash without one has none", async () => {
  const { repository, run, stackTip, state } = await branch("spanDown");
  const plan = sourceBelowMiddle(state, "defer");
  plan.layers[3]!.proposals[0]!.description = "- keeps the extra line";
  plan.layers[2]!.proposals[0]!.description = "- middle's own why";
  await run({ operation: "start", from: null, plan });
  await run({ operation: "apply" });
  const chain = async () => (await new GitArcStackController(repository).readChain(await stackTip())).map(({ layer }) => layer);
  const [one, sourceFirst, two, four] = await chain();
  await run({ operation: "start", from: null, plan: {
    onConflict: "defer", pinned: [], drop: [],
    layers: [
      { title: "one", proposals: [{ from: one!.proposalIds, title: "target and sibling" }] },
      { title: "source and middle", proposals: [{ from: [sourceFirst!.proposalIds[0]!, two!.proposalIds[0]!], title: "source and middle" }] },
      { title: "four", proposals: [{ from: four!.proposalIds, title: "extra renamed" }] },
    ],
  } });
  await run({ operation: "apply" });
  assert.deepEqual((await chain()).map(({ proposals }) => proposals?.map(({ description }) => description)), [[""], [""], ["- keeps the extra line"]]);
});

test("apply refuses once the stack moved, and undo refuses once the new stack was built on", async () => {
  const moved = await branch("ledger");
  await moved.run({ operation: "start", from: null, plan: null });
  await new WorkbenchGitCheckpointController().restackArc({ cwd: moved.cwd, threadId: "owner", drop: [moved.state.only] });
  await assert.rejects(moved.run({ operation: "apply" }), /stack moved/u);

  const built = await branch("ledger");
  await built.run({ operation: "start", from: built.state.second, plan: {
    onConflict: "defer", pinned: [], drop: [],
    from: built.state.second,
    layers: [{ title: "second to only", proposals: [{ from: [built.state.second, built.state.third, built.state.only], title: "squashed", description: "" }] }],
  } });
  await built.run({ operation: "apply" });
  await new WorkbenchGitCheckpointController().restackArc({ cwd: built.cwd, threadId: "owner", strip: [{ proposalId: built.state.first, paths: ["first.txt"] }] });
  await assert.rejects(built.run({ operation: "undo" }), /changed since the apply/u);
});
