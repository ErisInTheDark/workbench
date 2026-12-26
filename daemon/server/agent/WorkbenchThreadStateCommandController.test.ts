/*
 * No production exports. Tests thread_state ordering: a refused, undeclared, unpaired, unannounced or unrecovered mode or status applies
 * nothing else (open background questionnaires never refuse one, and every report lists them), a refused title
 * stops the status, an accepted call retitles before setting status, only an applied call stores its lists, and process documents are admitted
 * first, name any the new list drops, and are backed up on a mode switch. An unnamed top-level thread is refused until it names
 * itself, a top-level thread with no title is refused until it passes title, naming applies before anything else, and a name
 * changes only when the call passes it as currentName. Identity guidance renders only when a call assigns a new name.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ProofOfWorkChecklist } from "workbench-shared/workbench/thread/proof-of-work";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import type { WorkflowLedgerEntry, WorkflowMode } from "workbench-shared/workbench/thread/workflow-modes";
import type { WorkbenchThreadAgentNameClaim } from "../database/thread-state/WorkbenchThreadAgentNameStore";
import WorkbenchThreadStateCommandController, { readThreadAgentName, type WorkbenchThreadAgentName } from "./WorkbenchThreadStateCommandController";

const review: ProofOfWorkChecklist = { id: "review", hidden: false, items: [{ id: "review.coverage", label: "Coverage" }] };
const compaction: ProofOfWorkChecklist = { id: "compaction", hidden: false, items: [{ id: "compaction.narrative", label: "Narrative" }] };
const reviewMode: WorkflowMode = {
  name: "Review", icon: "flag", color: null, proofs: ["review"], resetOn: ["Brief"], from: [], after: null, status: "completed", asks: null, deny: [],
};
const implementMode: WorkflowMode = {
  name: "Implement", icon: "pen", color: null, proofs: [], resetOn: [], from: [], after: "message", status: null, asks: null, deny: [],
};

function ask(id: number, title: string): WorkbenchBackgroundQuestionnaire {
  return {
    id, requestKey: `key-${id}`, askedAfterItemId: null, createdAt: 0, waiting: false,
    request: { id: `key-${id}`, questions: [], submitLabel: "Send", summary: title, title },
  };
}

function fixture(ledger: WorkflowLedgerEntry[] = [], {
  titleFails = false, title = "Title", listed = [] as readonly string[], admitFails = false, backupFails = false, backedUp = true,
  openQuestionnaires = [] as readonly WorkbenchBackgroundQuestionnaire[],
  agent = { namedBy: "self", name: "lumi" } as WorkbenchThreadAgentName,
  claim = (candidates: readonly string[], _currentName: string | null): WorkbenchThreadAgentNameClaim => ({ kind: "named", name: candidates[0]! }),
} = {}) {
  const applied: string[] = [];
  const controller = new WorkbenchThreadStateCommandController({
    resolveCaller: async ({ threadId }) => ({ threadId }),
    readWorkflow: async () => ({
      overlays: { checklists: [review, compaction], modes: [reviewMode, implementMode] }, ledger, mode: "Implement", definition: null, processDocuments: listed, guards: [], projectRoot: null,
    }),
    writeSettings: async (_threadId, { processDocuments, guards }) => {
      applied.push(`settings:${processDocuments?.join() ?? "-"}|${guards?.map(guard => guard.command).join() ?? "-"}`);
    },
    admitProcessDocuments: async (_caller, paths) => {
      if (admitFails) throw new Error("Tracked files cannot be process documents.");
      applied.push(`admit:${paths.join()}`);
    },
    backupProcessDocuments: async (_caller, paths) => {
      if (backupFails) throw new Error("disk full");
      applied.push(`backup:${paths.join()}`);
      return backedUp ? ["commit"] : [];
    },
    readTurnItems: async () => [],
    readTitle: async () => title,
    setTitle: async (_caller, title) => {
      if (titleFails) throw new Error("Thread title mismatch.");
      applied.push(`title:${title}`);
    },
    readStatus: async () => "working",
    setStatus: async (_caller, status) => { applied.push(`status:${status}`); },
    readOpenBackgroundQuestionnaires: async () => openQuestionnaires,
    readScratch: async () => "C:/scratch/thread",
    readAgentName: async () => agent,
    claimAgentName: async (_threadId, candidates, currentName) => {
      const result = claim(candidates, currentName);
      if (result.kind === "named") applied.push(`name:${result.name}`);
      return result;
    },
    renderAgentIdentity: async (_caller, name) => `Agent identity for ${name}.`,
  });
  const call = async (state: object) => {
    const response = await controller.execute({ cwd: "C:/project", threadId: "thread", state }, new AbortController().signal);
    return { status: response.status, body: await response.text() };
  };
  return { applied, call };
}

test("an unresolved gate refuses the whole call but says its proofs were filed", async () => {
  const { applied, call } = fixture();
  const result = await call({ notApplicable: [], mode: "Review", status: "completed", title: "New" });
  assert.equal(result.status, 400);
  assert.deepEqual(applied, []);
  assert.match(result.body, /review\.coverage/u);
});

test("entering the paired mode needs completion in the same call, and completion needs the paired mode", async () => {
  const { applied, call } = fixture();
  assert.equal((await call({ proofs: { "review.coverage": "ok" }, mode: "Review" })).status, 400);
  assert.equal((await call({ status: "completed" })).status, 400);
  assert.equal((await call({ status: "blocked" })).status, 200);
  assert.deepEqual(applied, ["status:blocked"]);
});

test("open background questionnaires never refuse a mode or status, and every report lists them so stale ones can be cancelled", async () => {
  const open = fixture([{ kind: "mode", mode: "Implement" }], { openQuestionnaires: [ask(3, "Cache?"), ask(4, "Retries?")] });
  const leaving = await open.call({ proofs: { "review.coverage": "ok" }, mode: "Review", status: "completed" });
  assert.equal(leaving.status, 200);
  assert.match(leaving.body, /- 3: Cache\?\n- 4: Retries\?/u);
  assert.deepEqual(open.applied.filter(entry => entry.startsWith("status:")), ["status:completed"]);
});

test("after a compaction a checklist-gated mode is refused until the compaction checklist follows it, applying nothing else", async () => {
  const entering = { proofs: { "review.coverage": "ok" }, mode: "Review", status: "completed" };
  const compacted = fixture([{ kind: "mode", mode: "Implement" }, { kind: "compaction" }]);
  const refused = await compacted.call(entering);
  assert.equal(refused.status, 400);
  assert.match(refused.body, /compaction\.narrative/u);
  assert.deepEqual(compacted.applied, []);
  const recovered = fixture([
    { kind: "mode", mode: "Implement" }, { kind: "compaction" }, { kind: "proof", proof: { proofs: { "compaction.narrative": "request" } } },
  ]);
  assert.equal((await recovered.call(entering)).status, 200);
});

test("an accepted call retitles before setting status; a refused title stops the status", async () => {
  const accepted = fixture();
  const ok = await accepted.call({ proofs: { "review.coverage": "ok" }, mode: "Review", status: "completed", title: "New" });
  assert.equal(ok.status, 200);
  assert.deepEqual(accepted.applied, ["title:New", "status:completed"]);

  const refused = fixture([], { titleFails: true });
  const result = await refused.call({ proofs: { "review.coverage": "ok" }, mode: "Review", status: "completed", title: "New" });
  assert.equal(result.status, 400);
  assert.deepEqual(refused.applied, []);
});

test("an undeclared mode is refused with the declared ones, applying nothing else", async () => {
  const { applied, call } = fixture();
  const result = await call({ mode: "Fixing", title: "New" });
  assert.equal(result.status, 400);
  assert.match(result.body, /Unknown mode "Fixing"; declared: Review, Implement\./u);
  assert.deepEqual(applied, []);
});

test("a mode entered only after a message refuses a silent hop, applying nothing else, and admits once something was said", async () => {
  const silent = fixture([{ kind: "mode", mode: "Review" }]);
  const result = await silent.call({ mode: "Implement", title: "New" });
  assert.equal(result.status, 400);
  assert.match(result.body, /since you entered Review/u);
  assert.deepEqual(silent.applied, []);
  assert.equal((await fixture([{ kind: "mode", mode: "Review" }, { kind: "message", audience: "user" }]).call({ mode: "Implement" })).status, 200);
});

const announced: WorkflowLedgerEntry[] = [{ kind: "mode", mode: "Review" }, { kind: "message", audience: "user" }];

test("a refused process document applies nothing else, and a refused mode never touches the list", async () => {
  const refused = fixture(announced, { admitFails: true });
  const result = await refused.call({ processDocuments: ["tracked.md"], mode: "Implement", title: "New", status: "blocked" });
  assert.equal(result.status, 400);
  assert.match(result.body, /Tracked files/u);
  assert.deepEqual(refused.applied, []);
  const gated = fixture();
  assert.equal((await gated.call({ processDocuments: ["notes.md"], mode: "Fixing" })).status, 400);
  assert.deepEqual(gated.applied, []);
});

test("only an applied call stores the lists it names, and the report shows them", async () => {
  const gate = { tools: ["shell"], command: "gate" };
  const refused = fixture();
  assert.equal((await refused.call({ guards: [gate], processDocuments: ["notes.md"], mode: "Fixing" })).status, 400);
  assert.deepEqual(refused.applied, []);
  const guarded = fixture();
  const result = await guarded.call({ guards: [gate] });
  assert.deepEqual(guarded.applied, ["settings:-|gate"]);
  assert.match(result.body, /Tool guards:\n- shell: gate/u);
});

test("a mode switch backs up the list this call leaves in place; other calls never back up", async () => {
  const replaced = fixture(announced, { listed: ["old.md"] });
  const result = await replaced.call({ processDocuments: ["new.md"], mode: "Implement" });
  assert.equal(result.status, 200);
  assert.deepEqual(replaced.applied, ["admit:new.md", "settings:new.md|-", "backup:new.md"]);
  assert.match(result.body, /Process documents: new\.md\./u);
  assert.match(result.body, /backed up/u);
  const kept = fixture(announced, { listed: ["old.md"] });
  await kept.call({ mode: "Implement" });
  assert.deepEqual(kept.applied, ["backup:old.md"]);
  const titled = fixture(announced, { listed: ["old.md"] });
  await titled.call({ title: "New" });
  assert.deepEqual(titled.applied, ["title:New"]);
  const empty = fixture(announced);
  await empty.call({ mode: "Implement" });
  assert.deepEqual(empty.applied, []);
});

test("a list that drops prior documents names each one it removed; refused or keeping lists name none", async () => {
  const listed = ["keep.md", "dropped.md", "gone\\notes.md"];
  const replaced = await fixture(announced, { listed }).call({ processDocuments: ["keep.md", "new.md", "gone/notes.md"] });
  const removed = replaced.body.split("\n").filter(line => /removed/iu.test(line));
  assert.equal(removed.length, 1);
  assert.match(removed[0]!, /dropped\.md/u);
  assert.doesNotMatch(removed[0]!, /keep\.md|notes\.md/u);
  const cleared = await fixture(announced, { listed }).call({ processDocuments: [] });
  assert.match(cleared.body, /removed.*keep\.md.*dropped\.md/iu);
  const refused = await fixture(announced, { listed, admitFails: true }).call({ processDocuments: ["new.md"] });
  assert.doesNotMatch(refused.body, /removed/iu);
  const kept = await fixture(announced, { listed }).call({ processDocuments: [...listed, "more.md"] });
  assert.doesNotMatch(kept.body, /removed/iu);
});

test("an unchanged backup stays quiet and a failed one is reported without holding up the mode", async () => {
  const unchanged = await fixture(announced, { listed: ["notes.md"], backedUp: false }).call({ mode: "Implement" });
  assert.doesNotMatch(unchanged.body, /backed up|backup/u);
  const failed = await fixture(announced, { listed: ["notes.md"], backupFails: true }).call({ mode: "Implement" });
  assert.equal(failed.status, 200);
  assert.match(failed.body, /Entered Implement/u);
  assert.match(failed.body, /backup failed: disk full/u);
});

const NAMES = ["stella", "piper", "nova", "mimi", "suki", "bree", "dot", "fern", "wren", "lumi"];
const unnamed: WorkbenchThreadAgentName = { namedBy: "self", name: null };

test("an unnamed top-level thread is refused until it names itself, and naming applies before the rest of the call", async () => {
  const bare = fixture(announced, { agent: unnamed });
  const refused = await bare.call({ mode: "Implement", title: "New" });
  assert.equal(refused.status, 400);
  assert.match(refused.body, /Name yourself first/u);
  assert.doesNotMatch(refused.body, /Agent identity/u);
  assert.deepEqual(bare.applied, []);
  const naming = fixture(announced, { agent: unnamed });
  const named = await naming.call({ names: NAMES, mode: "Implement", title: "New" });
  assert.equal(named.status, 200);
  assert.deepEqual(naming.applied, ["name:stella", "title:New"]);
  assert.match(named.body, /^Agent identity for stella\.$/mu);
});

test("a titleless top-level thread must pass both names and title, and a refused title never locks the name", async () => {
  const neither = fixture(announced, { agent: unnamed, title: "" });
  const missingBoth = await neither.call({ mode: "Implement" });
  assert.equal(missingBoth.status, 400);
  assert.match(missingBoth.body, /Name yourself first/u);
  assert.match(missingBoth.body, /Set your task title first/u);
  assert.deepEqual(neither.applied, []);

  const namesOnly = fixture(announced, { agent: unnamed, title: "" });
  const missingTitle = await namesOnly.call({ names: NAMES, mode: "Implement" });
  assert.equal(missingTitle.status, 400);
  assert.match(missingTitle.body, /Set your task title first/u);
  assert.deepEqual(namesOnly.applied, []);

  const titleOnly = fixture(announced, { agent: unnamed, title: "" });
  const missingName = await titleOnly.call({ title: "New" });
  assert.equal(missingName.status, 400);
  assert.match(missingName.body, /Name yourself first/u);
  assert.doesNotMatch(missingName.body, /Set your task title first/u);
  assert.deepEqual(titleOnly.applied, []);

  const both = fixture(announced, { agent: unnamed, title: "" });
  const accepted = await both.call({ names: NAMES, mode: "Implement", title: "New" });
  assert.equal(accepted.status, 200);
  assert.deepEqual(both.applied, ["name:stella", "title:New"]);
});

test("a named top-level thread with no title is refused until it passes title", async () => {
  const refusedFixture = fixture(announced, { title: "" });
  const refused = await refusedFixture.call({ mode: "Implement" });
  assert.equal(refused.status, 400);
  assert.match(refused.body, /Set your task title first/u);
  assert.deepEqual(refusedFixture.applied, []);

  const titled = fixture(announced, { title: "" });
  const accepted = await titled.call({ mode: "Implement", title: "New" });
  assert.equal(accepted.status, 200);
  assert.deepEqual(titled.applied, ["title:New"]);
});

test("a task slice's run names itself like a top-level thread, its provisional name counting as none", () => {
  assert.deepEqual(readThreadAgentName({ entryKind: "subagent", name: "Run A" }, true), unnamed);
  assert.deepEqual(readThreadAgentName({ entryKind: "subagent", name: "Mira" }, true), { namedBy: "self", name: "Mira" });
  assert.deepEqual(readThreadAgentName({ entryKind: "subagent", name: "Run A" }, false), { namedBy: "parent", name: "Run A" });
  assert.deepEqual(readThreadAgentName({ entryKind: "thread" }, false), unnamed);
});

test("subagents are never asked to set a task title", async () => {
  const child = fixture(announced, { agent: { namedBy: "parent", name: "mira" }, title: "" });
  const result = await child.call({});
  assert.equal(result.status, 200);
  assert.deepEqual(child.applied, []);
});

test("candidates all taken apply nothing else, and a refused mode never locks a name", async () => {
  const taken = fixture(announced, { agent: unnamed, claim: () => ({ kind: "taken" }) });
  const result = await taken.call({ names: NAMES, title: "New" });
  assert.equal(result.status, 400);
  assert.match(result.body, /every candidate is too close/u);
  assert.deepEqual(taken.applied, []);
  const gated = fixture(announced, { agent: unnamed });
  assert.equal((await gated.call({ names: NAMES, mode: "Fixing" })).status, 400);
  assert.deepEqual(gated.applied, []);
});

test("a name stays unless currentName names it: listing it again is accepted, other lists are refused, and subagents never pass names", async () => {
  const listed = fixture(announced);
  const listedResult = await listed.call({ names: NAMES.map(name => name.toUpperCase()) });
  assert.equal(listedResult.status, 200);
  assert.doesNotMatch(listedResult.body, /Agent identity/u);
  assert.deepEqual(listed.applied, []);
  const other = fixture(announced);
  const refused = await other.call({ names: NAMES.slice(0, 9).concat("zara"), title: "New" });
  assert.equal(refused.status, 400);
  assert.match(refused.body, /currentName "lumi"/u);
  assert.deepEqual(other.applied, []);
  const child = fixture(announced, { agent: { namedBy: "parent", name: "mira" } });
  assert.doesNotMatch((await child.call({})).body, /Agent identity/u);
  assert.equal((await child.call({ names: NAMES })).status, 400);
  assert.equal((await child.call({ names: NAMES, currentName: "mira" })).status, 400);
});

test("chosen names take letters only, while a Workbench-given name may still be listed as kept", async () => {
  for (const invalid of ["sparkle-scout", "Lily INFINITE", "O'Brien", "Agent1"]) {
    const naming = fixture(announced, { agent: unnamed });
    const refused = await naming.call({ names: [...NAMES.slice(1), invalid], title: "New" });
    assert.equal(refused.status, 400, invalid);
    assert.match(refused.body, /Agent names are letters only/u);
    assert.deepEqual(naming.applied, []);
  }
  const adopted = fixture(announced, { agent: { namedBy: "self", name: "Little Joe" } });
  assert.equal((await adopted.call({ names: [...NAMES.slice(1), "Little Joe"] })).status, 200);
});

test("proof-only calls and kept names never re-announce a thread's name", async () => {
  const proofOnly = fixture(announced);
  const proofResult = await proofOnly.call({ proofs: { "review.coverage": "ok" } });
  assert.equal(proofResult.status, 200);
  assert.doesNotMatch(proofResult.body, /Agent identity/u);
  assert.deepEqual(proofOnly.applied, []);
  const kept = fixture(announced, { claim: () => ({ kind: "kept", name: "lumi" }) });
  const keptResult = await kept.call({ names: NAMES, currentName: "lumi" });
  assert.equal(keptResult.status, 200);
  assert.doesNotMatch(keptResult.body, /Agent identity/u);
  assert.deepEqual(kept.applied, []);
});

test("passing the current name renames before anything else applies, and a wrong or lone currentName applies nothing", async () => {
  const renamed = fixture(announced);
  const result = await renamed.call({ names: ["zara", ...NAMES.slice(1)], currentName: "LUMI", title: "New" });
  assert.equal(result.status, 200);
  assert.deepEqual(renamed.applied, ["name:zara", "title:New"]);
  assert.match(result.body, /^Agent identity for zara\.$/mu);
  for (const state of [{ names: NAMES, currentName: "mira", title: "New" }, { currentName: "lumi", title: "New" }]) {
    const wrong = fixture(announced);
    assert.equal((await wrong.call(state)).status, 400);
    assert.deepEqual(wrong.applied, []);
  }
  const stale = fixture(announced, { claim: () => ({ kind: "locked", name: "nova" }) });
  const raced = await stale.call({ names: NAMES, currentName: "lumi", title: "New" });
  assert.equal(raced.status, 400);
  assert.deepEqual(stale.applied, []);
  const unnamedRename = fixture(announced, { agent: unnamed });
  assert.equal((await unnamedRename.call({ names: NAMES, currentName: "lumi", title: "New" })).status, 400);
  assert.deepEqual(unnamedRename.applied, []);
});

test("invalid proofs are rejected before anything runs", async () => {
  const { applied, call } = fixture();
  assert.equal((await call({ proofs: { "review.coverage": "ok" }, notApplicable: ["review.coverage"], status: "blocked" })).status, 400);
  assert.deepEqual(applied, []);
});
