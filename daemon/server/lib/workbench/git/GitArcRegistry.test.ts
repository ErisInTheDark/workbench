/*
 * Exports: none. Tests protect thread-keyed Git arc ownership, unclaimed paths, foreign-row hiding, and raw-row preservation.
 */
import assert from "node:assert/strict";
import test from "node:test";

import GitArcRegistry, {
  GIT_ARC_REGISTRY_VERSION, GitArcStorageUnconvertedError, getGitArcLiveClaimPaths, listGitArcUnclaimedPaths, REGISTRY_REF,
  type GitArcRegistryEntry,
} from "./GitArcRegistry";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import { setGitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import type { GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

// Rows here live in the legacy registry blob of a stub repository; the state-tree registry has its own ward.
setGitArcStateEnabled(false);

function entry(threadId: string, claimedPaths: string[]): GitArcRegistryEntry {
  return {
    checkpointCommit: threadId.padEnd(40, "0").slice(0, 40),
    claimedPaths,
    intentDescription: "",
    intentName: threadId,
    phase: "active",
    proposalId: null,
    proposalIds: [],
    retainedArc: null,
    threadId,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function input(threadId: string, claimedPaths: string[]): Omit<GitArcRegistryEntry, "updatedAt"> {
  const { updatedAt: _updatedAt, ...value } = entry(threadId, claimedPaths);
  return value;
}

test("unclaimed paths exclude live claims in projects and never exist on machines", () => {
  const entries = [entry("owner", ["src"]), { ...entry("stashed", ["stashed.ts"]), phase: "stashed" as const }];
  const changed = ["src/owned.ts", "stashed.ts", "loose.ts", "excluded.ts"];
  assert.deepEqual(listGitArcUnclaimedPaths({ machine: false }, changed, entries, ["excluded.ts"]), ["stashed.ts", "loose.ts"]);
  assert.deepEqual(listGitArcUnclaimedPaths({ machine: true }, changed, entries), []);
});

test("stashed entries retain their complete path set without exposing live claims", () => {
  const stashed = { ...entry("stashed", ["one.ts", "two.ts"]), phase: "stashed" as const };
  assert.deepEqual(stashed.claimedPaths, ["one.ts", "two.ts"]);
  assert.deepEqual(getGitArcLiveClaimPaths(stashed), []);
});

function fixture(entries: unknown[], extra: { version?: number } = {}) {
  const written = new Map<string, string>();
  let nextBlob = 0;
  const repository = {
    root: "C:/repo",
    readBlobAtRef: async (ref: string) => ref === REGISTRY_REF
      ? { blob: "a".repeat(40), contents: `${JSON.stringify({ entries, ...extra, version: extra.version ?? GIT_ARC_REGISTRY_VERSION })}\n` }
      : null,
    writeBlob: async (contents: string) => {
      const blob = String(++nextBlob).padStart(40, "b");
      written.set(blob, contents);
      return blob;
    },
  } as unknown as WorkbenchGitRepository;
  // Owners bound at this repository resolve; a foreign row belongs to a thread bound elsewhere.
  const resolve: GitArcThreadIdentityResolver = async ({ threadId }) => (threadId === "foreign" ? null : { threadId });
  return { registry: new GitArcRegistry(repository, resolve), written };
}

test("adopted saved work survives ordinary claim edits and follows checkpoint history", async () => {
  const owner = entry("owner", ["owned.ts"]);
  owner.savedStash = {
    checkpointCommit: "a".repeat(40), paths: ["saved.ts"], intentName: "saved",
    intentDescription: "", proposalIds: [],
  };
  const { registry, written } = fixture([owner]);
  const revised = await registry.prepareSet({
    ...input("owner", ["owned.ts", "more.ts"]), checkpointCommit: "b".repeat(40),
  }, owner.checkpointCommit);
  const persisted = JSON.parse(written.get(revised.updates[0]!.newValue)!) as { entries: GitArcRegistryEntry[] };
  assert.deepEqual(persisted.entries[0]?.savedStash, owner.savedStash);
  const remapped = await registry.prepareCommitRemap(new Map([["a".repeat(40), "c".repeat(40)]]));
  assert.ok(remapped);
  const history = JSON.parse(written.get(remapped.newValue)!) as { entries: GitArcRegistryEntry[] };
  assert.equal(history.entries[0]?.savedStash?.checkpointCommit, "c".repeat(40));
  await assert.rejects(registry.prepareRelease({ threadId: "owner" }), /saved work/u);
});

test("registry conformance preserves valid active ownership and drops only malformed rows without writing", async (context) => {
  const valid = { ...entry("owner", ["owned.ts"]), activeClaimedPaths: ["owned.ts"], futureField: "kept" };
  context.mock.method(console, "warn", () => undefined);
  const { registry, written } = fixture([valid, { checkpointCommit: "broken" }, "not-an-entry"]);

  const rows = await registry.list();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.activeClaimedPaths, ["owned.ts"]);
  assert.equal((rows[0] as GitArcRegistryEntry & { futureField?: string })?.futureField, "kept");
  assert.equal(written.size, 0, "read-time conformance never eagerly migrates the registry");
});

test("a provider-keyed registry fails closed until its storage converts", async () => {
  const { registry, written } = fixture([{ ...entry("owner", ["owned.ts"]), harness: "codex" }], { version: 1 });
  await assert.rejects(registry.list(), GitArcStorageUnconvertedError);
  await assert.rejects(registry.prepareClaim(input("owner", ["new.ts"])), GitArcStorageUnconvertedError);
  assert.equal(written.size, 0);
});

test("projections hide foreign rows, which every mutation preserves verbatim", async (context) => {
  const owner = entry("owner", []);
  const sibling = entry("sibling", ["sibling.ts"]);
  sibling.retainedArc = {
    checkpointCommit: sibling.checkpointCommit,
    claimedPaths: ["retained.ts"],
    intentDescription: "",
    intentName: "retained",
    phase: "active",
    proposalIds: [],
  };
  const foreign = entry("foreign", ["foreign.ts"]);
  const rows = [owner, sibling, foreign];
  const remapped = "c".repeat(40);

  const { registry: reader } = fixture(rows);
  assert.deepEqual((await reader.list()).map(({ threadId }) => threadId), ["owner", "sibling"]);
  assert.equal(await reader.find({ threadId: "foreign" }), null);

  for (const operation of ["claim", "set", "release"] as const) {
    await context.test(operation, async () => {
      const { registry, written } = fixture(rows);
      const mutation = operation === "claim"
        ? await registry.prepareClaim(input("owner", ["new.ts"]), {
          expectedCheckpointCommit: owner.checkpointCommit,
          commitRemaps: new Map([[sibling.checkpointCommit, remapped]]),
        })
        : operation === "set"
          ? await registry.prepareSet(input("owner", ["new.ts"]), owner.checkpointCommit)
          : await registry.prepareRelease({ threadId: "owner" }, {
            expectedCheckpointCommit: owner.checkpointCommit,
            commitRemaps: new Map([[sibling.checkpointCommit, remapped]]),
          });
      assert.ok(mutation);
      const update = mutation.updates.find(candidate => candidate.ref === REGISTRY_REF)!;
      assert.equal(update.oldValue, "a".repeat(40), "publication retains the original CAS boundary");
      const stored = JSON.parse(written.get(update.newValue)!) as { entries: GitArcRegistryEntry[]; version: number };
      assert.equal(stored.version, GIT_ARC_REGISTRY_VERSION);
      assert.equal(stored.entries.filter(row => row.threadId === "owner").length, operation === "release" ? 0 : 1);
      assert.deepEqual(stored.entries.find(row => row.threadId === "foreign"), foreign);
      assert.deepEqual(
        mutation.nextState.entries,
        stored.entries.filter(row => row.threadId !== "foreign"),
        "returned projection follows persisted row order",
      );
      const returnedSibling = mutation.nextState.entries.find(row => row.threadId === "sibling")!;
      assert.equal(returnedSibling.checkpointCommit, operation === "set" ? sibling.checkpointCommit : remapped);
      assert.equal(returnedSibling.retainedArc?.checkpointCommit, operation === "set" ? sibling.checkpointCommit : remapped);
    });
  }

  const { registry, written } = fixture(rows);
  await assert.rejects(registry.prepareClaim(input("owner", ["new.ts"]), { expectedCheckpointCommit: "stale" }), /changed/u);
  await assert.rejects(registry.prepareSet(input("owner", ["new.ts"]), "stale"), /changed/u);
  await assert.rejects(registry.prepareRelease({ threadId: "owner" }, { expectedCheckpointCommit: "stale" }), /changed/u);
  assert.equal(written.size, 0, "stale ownership never prepares publication");
  await assert.rejects(registry.prepareClaim(input("owner", ["sibling.ts"]), {
    expectedCheckpointCommit: owner.checkpointCommit,
  }), /overlap/u);
  assert.equal(written.size, 0, "sibling collisions still block claims");
  const unrelated = await registry.prepareClaim(input("newcomer", ["foreign.ts"]));
  const withForeign = JSON.parse(written.get(unrelated.updates[0]!.newValue)!) as { entries: GitArcRegistryEntry[] };
  assert.deepEqual(withForeign.entries.map(({ threadId }) => threadId).sort(), ["foreign", "newcomer", "owner", "sibling"],
    "a foreign row never blocks or loses to a claim on its paths");
});
