/*
 * Exports: none. Protect compact status protocol semantics and literal round-trips.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { formatGitArcStatus, GitArcStatusSchema, parseGitArcStatus, projectGitArcStatus, type GitArcStatus } from "./git-arc-status";

const empty: GitArcStatus = {
  pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [],
};

test("compact status preserves counts separately from expanded and ambiguous literal paths", () => {
  const dirtyClaims = ["1", "comma, file", '"quoted"', "line\nbreak", "ordinary", "last"];
  const input = { ...empty, dirtyClaims, cleanClaims: dirtyClaims.slice(0, 5), unclaimedDirt: dirtyClaims };
  const compact = parseGitArcStatus(formatGitArcStatus(input));
  assert.ok(compact.success);
  assert.equal(compact.data.dirtyClaims, 6);
  assert.deepEqual(compact.data.cleanClaims, dirtyClaims.slice(0, 5));
  const expanded = parseGitArcStatus(formatGitArcStatus(input, ["dirty"]));
  assert.ok(expanded.success);
  assert.deepEqual(expanded.data.dirtyClaims, dirtyClaims);
  assert.equal(expanded.data.unclaimedDirt, 6);
});

test("stacked claims round trip apart from clean claims, compact or expanded with them", () => {
  const stackedClaims = Array.from({ length: 6 }, (_, index) => `sealed/${index}.ts`);
  const input = { ...empty, cleanClaims: ["free.ts"], stackedClaims };
  const compact = parseGitArcStatus(formatGitArcStatus(input));
  assert.ok(compact.success);
  assert.deepEqual(compact.data.cleanClaims, ["free.ts"]);
  assert.equal(compact.data.stackedClaims, 6);
  assert.deepEqual(parseGitArcStatus(formatGitArcStatus(input, ["clean"])).data?.stackedClaims, stackedClaims);
  assert.equal("stackedClaims" in projectGitArcStatus(empty), false);
});

test("an empty status says so and parses back to empty", () => {
  const output = formatGitArcStatus(empty);
  assert.notEqual(output, "", "agents read silence as unknown ownership");
  assert.deepEqual(parseGitArcStatus(output).data, empty);
  assert.equal(parseGitArcStatus(`${output}\n${output}`).success, false);
});

test("baseline guards are absent by default and round trip only when selected", () => {
  const input = { ...empty, baselineClaims: ["src/sealed.ts"] };
  assert.equal(formatGitArcStatus(input), "");
  assert.equal("baselineClaims" in projectGitArcStatus(input), false);
  const output = formatGitArcStatus(input, ["baseline"]);
  assert.equal(output, "Baseline claims: src/sealed.ts");
  assert.deepEqual(parseGitArcStatus(output).data, input);
  assert.deepEqual(projectGitArcStatus(input, ["baseline"]).baselineClaims, ["src/sealed.ts"]);
});

test("big stacks count layers unless selected, and small stacks still name their proposals", () => {
  const layers = Array.from({ length: 6 }, (_, index) => ({
    title: `layer, ${index}`, pending: [{ proposalId: `proposal-${index}`, title: "sealed, work" }],
  }));
  const big = { ...empty, stacked: layers };
  const output = formatGitArcStatus(big);
  assert.equal(output, "Stacked layers: 6");
  assert.equal(parseGitArcStatus(output).data?.stacked, 6);
  assert.equal(projectGitArcStatus(big).stacked, 6);
  assert.deepEqual(parseGitArcStatus(formatGitArcStatus(big, ["layers"])).data?.stacked, layers);
  assert.deepEqual(projectGitArcStatus(big, ["layers"]).stacked, layers);
  const small = { ...empty, stacked: layers.slice(0, 5) };
  assert.deepEqual(parseGitArcStatus(formatGitArcStatus(small)).data?.stacked, small.stacked);
  assert.equal(parseGitArcStatus("Stacked layers: 6\nStacked layers: 7").success, false);
});

test("status round-trips proposal identities and recovery counts without section injection", () => {
  const input: GitArcStatus = {
    ...empty,
    pending: [{ proposalId: "pending", title: "commas, quotes \" and\nDirty claims: fake" }],
    accepted: [{ proposalId: "accepted", title: "words as words", commitSha: "a".repeat(40) }],
    unavailable: [{ proposalId: "gone", title: "because, reasons", reason: "Moved \"away\", because\nProposals pending: fake" }],
    recovery: [{
      kind: "lost",
      paths: ["comma, file"], headMovement: "incompatible", commits: [{
        commit: "b".repeat(40), subject: "comma, subject", changedPaths: [],
      }], omittedCommits: 2,
      comparison: [{ path: "tab\tfile", additions: 0, deletions: 0, kind: "update", binary: true }],
    }],
  };
  const parsed = parseGitArcStatus(formatGitArcStatus(input));
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data, input);
  assert.deepEqual(parseGitArcStatus(formatGitArcStatus(input).replaceAll("\n", "\r\n")).data, input);
  assert.equal(parseGitArcStatus("Dirty claims: one\nDirty claims: two").success, false);
  assert.equal(parseGitArcStatus('Dirty claims: "unterminated').success, false);
});

test("dirt stashes round trip with their file counts and parked state", () => {
  const input: GitArcStatus = {
    ...empty,
    dirtStashes: [{ fileCount: 2, name: "perf-a", parked: false }, { fileCount: 1, name: "perf.b_2", parked: true }],
  };
  const output = formatGitArcStatus(input);
  assert.equal(output, "Dirt stashes: perf-a (2 files), perf.b_2 (1 file) parked");
  assert.deepEqual(parseGitArcStatus(output).data, input);
  assert.equal(parseGitArcStatus("Dirt stashes: perf-a").success, false);
});

test("stacked layers round trip in order, separate from unsealed pending proposals", () => {
  const input: GitArcStatus = {
    ...empty,
    pending: [{ proposalId: "top", title: "unsealed" }],
    stacked: [
      { title: 'fix "cache", pending: fake', pending: [{ proposalId: "a", title: "first, sealed" }, { proposalId: "b", title: "second" }] },
      { title: "add layer two", pending: [{ proposalId: "c", title: "third" }] },
    ],
  };
  const parsed = parseGitArcStatus(formatGitArcStatus(input));
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data, input);
});

test("clean claim loss omits empty comparison noise", () => {
  const input: GitArcStatus = {
    ...empty,
    recovery: [{
      kind: "lost",
      paths: ["one.ts"], headMovement: "same", commits: [], comparison: [], omittedCommits: 0,
    }],
  };
  const output = formatGitArcStatus(input);
  assert.equal(output, "Lost claims: one.ts");
  assert.doesNotMatch(output, /Changes since claim loss/u);
  assert.deepEqual(parseGitArcStatus(output).data, input);
  assert.deepEqual(parseGitArcStatus(`${output}\nChanges since claim loss: none`).data, input);
});

test("invalid recovery evidence is rejected", () => {
  assert.equal(parseGitArcStatus("Lost claims: one\nHEAD since claim loss: unexpected").success, false);
});

test("stashed claims round trip with the user-alignment warning", () => {
  const input = { ...empty, stashedClaims: ["src/a.ts", "src/b.ts"] };
  const output = formatGitArcStatus(input);
  assert.equal(output, [
    "Stashed claims: src/a.ts, src/b.ts",
    "Arc stashed: only continue working or unstash when you and the user are on the same page about resuming this work.",
  ].join("\n"));
  assert.deepEqual(parseGitArcStatus(output).data, input);
});

test("restored claims round trip with rebaseline evidence and guidance", () => {
  const output = [
    "Restored claims: src/a.ts",
    `Intersecting commits before restore: ${"a".repeat(40)} "change, while stashed"`,
    "Changes after restore:",
    "comparison 1",
    "U\t+4\t-1\tsrc/a.ts",
    "total +4 -1 (5 changed lines)",
    "Arc restored: checkpoint rebased to current HEAD; inspect the restored diff and resolve any conflict markers before continuing.",
  ].join("\n");
  const parsed = parseGitArcStatus(output);
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data.recovery, [{
    paths: ["src/a.ts"],
    headMovement: "fast-forward",
    commits: [{ commit: "a".repeat(40), subject: "change, while stashed", changedPaths: [] }],
    comparison: [{ path: "src/a.ts", additions: 4, deletions: 1, kind: "update", binary: false }],
    omittedCommits: 0,
    kind: "restored",
  }]);
  assert.equal(formatGitArcStatus(GitArcStatusSchema.parse(parsed.data)), output);
  assert.equal(parseGitArcStatus("Restored claims: src/a.ts").success, false);
});
