/* Exports: none. Tests protect one-way arc storage conversion: nothing lost, one atomic move, reads unchanged, retry on failure, once per process. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { GIT_ARC_THREAD_REFS, LEGACY_GIT_ARC_AGENT_REFS } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcStorageLayout, { type GitArcLegacyOwnerResolver } from "./GitArcStorageLayout";
import { GIT_ARC_REGISTRY_VERSION, GitArcStorageUnconvertedError, REGISTRY_REF } from "./GitArcRegistry";
import GitTestFixtureCache from "./GitTestFixtureCache";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import GitArcStateConversion from "./arc-state/GitArcStateConversion";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import { setGitArcStateEnabled } from "./arc-state/git-arc-state-switch";

// Provider-keyed layouts predate the state tree; their conversion runs on legacy storage.
setGitArcStateEnabled(false);
const fixtures = new GitTestFixtureCache();
const canonical = "thread-canonical";
const nativeOwner = "thread-native-owner";

/** Owners as identity admits them: the canonical id itself, one oldest-layout native id, and nothing for `ghost`. */
const resolveOwner: GitArcLegacyOwnerResolver = async ({ harness, threadId }) => {
  if (threadId === canonical) return canonical;
  if (threadId === "native-1" && harness === null) return nativeOwner;
  return null;
};

const listRefs = async (repository: WorkbenchGitRepository, namespace: string) =>
  (await repository.listRefsWithValues(namespace)).map(({ ref, value }) => ({ ref, value })).sort((left, right) => left.ref.localeCompare(right.ref));

/**
 * Rewrites a live thread-keyed arc into the provider-keyed layout an older daemon wrote, plus a native-id ref, an orphan,
 * and an older provider-less copy of one checkpoint name holding other contents.
 */
async function writeLegacyLayout(repository: WorkbenchGitRepository) {
  const threadRefs = await listRefs(repository, GIT_ARC_THREAD_REFS);
  const stored = await repository.readBlobAtRef(REGISTRY_REF);
  assert.ok(stored);
  const entries = (JSON.parse(stored.contents) as { entries: Array<Record<string, unknown>> }).entries.map(entry => ({ ...entry, harness: "codex" }));
  const ghost = { ...entries[0]!, threadId: "ghost" };
  const registry = await repository.writeBlob(`${JSON.stringify({ entries: [...entries, ghost], version: 1 })}\n`);
  const checkpoint = threadRefs.find(({ ref }) => ref.includes("/checkpoints/"))!;
  const head = await repository.readRef("HEAD");
  assert.ok(head && head !== checkpoint.value);
  const shadowed = { ref: checkpoint.ref.replace(GIT_ARC_THREAD_REFS, LEGACY_GIT_ARC_AGENT_REFS), value: head };
  await repository.updateRefs([
    ...threadRefs.map(({ ref, value }) => ({ newValue: value, oldValue: null, ref: ref.replace(GIT_ARC_THREAD_REFS, `${LEGACY_GIT_ARC_AGENT_REFS}/codex`) })),
    { newValue: checkpoint.value, oldValue: null, ref: `${LEGACY_GIT_ARC_AGENT_REFS}/native-1/checkpoints/0-native` },
    { newValue: checkpoint.value, oldValue: null, ref: `${LEGACY_GIT_ARC_AGENT_REFS}/codex/ghost/checkpoints/0-ghost` },
    { newValue: shadowed.value, oldValue: null, ref: shadowed.ref },
    { newValue: registry, oldValue: stored.blob, ref: REGISTRY_REF },
  ], threadRefs.map(({ ref, value }) => ({ oldValue: value, ref })));
  return { checkpoint, shadowed, threadRefs };
}

async function legacyRepository(context: test.TestContext) {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: fixture.root, threadId: canonical };
  await controller.createAndStartPlan({ ...identity, intentName: "survive conversion", paths: ["two.txt"] });
  await fs.writeFile(path.join(fixture.root, "two.txt"), "changed\n");
  const status = await controller.readStatus(identity);
  const legacy = await writeLegacyLayout(repository);
  return { controller, fixture, identity, repository, status, ...legacy };
}

test("conversion moves every owned ref and row at once, deletes what nobody owns, and the arc reads exactly as before", async context => {
  const { checkpoint, controller, identity, repository, shadowed, status, threadRefs } = await legacyRepository(context);
  await assert.rejects(controller.readStatus(identity), GitArcStorageUnconvertedError);

  const result = await GitArcStorageLayout.convert(repository, resolveOwner);
  assert.deepEqual(result, {
    converted: true, keptRefs: 1, movedRefs: threadRefs.length + 1, prunedRefs: 1, prunedRegistryEntries: 1,
  });
  assert.deepEqual(await listRefs(repository, LEGACY_GIT_ARC_AGENT_REFS), [shadowed],
    "only a source another owned source shadowed with other contents stays behind");
  assert.deepEqual(await listRefs(repository, GIT_ARC_THREAD_REFS), [
    ...threadRefs, { ref: `${GIT_ARC_THREAD_REFS}/${nativeOwner}/checkpoints/0-native`, value: checkpoint.value },
  ].sort((left, right) => left.ref.localeCompare(right.ref)));
  const registry = JSON.parse((await repository.readBlobAtRef(REGISTRY_REF))!.contents) as {
    entries: Array<Record<string, unknown>>; version: number;
  };
  assert.equal(registry.version, GIT_ARC_REGISTRY_VERSION);
  assert.deepEqual(registry.entries.map(entry => [entry.threadId, "harness" in entry]), [[canonical, false]]);
  assert.deepEqual(await controller.readStatus(identity), status);

  assert.equal((await GitArcStorageLayout.convert(repository, resolveOwner)).converted, false);
});

test("refs naming objects Git no longer has are deleted rather than blocking conversion", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  // Git refuses to write a ref to a missing object, so the leftover is written the way an object pruned under it looks.
  const dangling = `${LEGACY_GIT_ARC_AGENT_REFS}/codex/${canonical}/checkpoints/0-gone`;
  await fs.mkdir(path.join(fixture.root, ".git", path.dirname(dangling)), { recursive: true });
  await fs.writeFile(path.join(fixture.root, ".git", dangling), `${"1".repeat(40)}\n`);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const result = await GitArcStorageLayout.convert(repository, resolveOwner);
  assert.deepEqual([result.converted, result.prunedRefs, result.movedRefs], [true, 1, 0]);
  assert.deepEqual(await listRefs(repository, LEGACY_GIT_ARC_AGENT_REFS), []);
});

test("a registry that changes during conversion leaves the provider-keyed layout untouched", async context => {
  const { repository, threadRefs } = await legacyRepository(context);
  const legacyRefs = await listRefs(repository, LEGACY_GIT_ARC_AGENT_REFS);
  let raced = false;
  const racing: GitArcLegacyOwnerResolver = async input => {
    if (!raced) {
      raced = true;
      await repository.updateRef(REGISTRY_REF, await repository.writeBlob(`${JSON.stringify({ entries: [], version: 1 })}\n`));
    }
    return await resolveOwner(input);
  };
  await assert.rejects(GitArcStorageLayout.convert(repository, racing));
  assert.deepEqual(await listRefs(repository, LEGACY_GIT_ARC_AGENT_REFS), legacyRefs);
  assert.deepEqual(await listRefs(repository, GIT_ARC_THREAD_REFS), []);
  assert.ok(threadRefs.length > 0);
});

test("a failed conversion is logged and retried by the next transition, then never repeated", async context => {
  const { controller, fixture, identity, status } = await legacyRepository(context);
  const failures: string[] = [];
  context.mock.method(console, "error", (line: string) => { failures.push(line); });
  context.mock.method(console, "info", () => {});
  let calls = 0;
  const layout = new GitArcStorageLayout(async input => {
    calls += 1;
    if (calls === 1) throw new Error("identity unavailable");
    return await resolveOwner(input);
  });
  let leases = 0;
  const exclusive = async (operation: () => Promise<void>) => { leases += 1; await operation(); };

  await layout.ensure(fixture.root, exclusive);
  assert.match(failures.join("\n"), /identity unavailable/u);
  await assert.rejects(controller.readStatus(identity), GitArcStorageUnconvertedError);
  await layout.ensure(fixture.root, exclusive);
  assert.deepEqual(await controller.readStatus(identity), status);
  await layout.ensure(fixture.root, exclusive);
  assert.equal(leases, 2);
});

test("a repository checked before the state tree turned on still cuts over, and a failed cutover fails its caller", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const identity = { cwd: fixture.root, threadId: canonical };
  await new WorkbenchGitCheckpointController().createAndStartPlan({ ...identity, intentName: "cut over", paths: ["two.txt"] });
  context.mock.method(console, "info", () => {});
  const failures: string[] = [];
  context.mock.method(console, "error", (line: string) => { failures.push(line); });
  let leases = 0;
  const exclusive = async (operation: () => Promise<void>) => { leases += 1; await operation(); };
  const layout = new GitArcStorageLayout(resolveOwner);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  await layout.ensure(fixture.root, exclusive);
  assert.equal(await repository.readRef(GIT_ARC_STATE_REF), null);

  // dxlint-ignore es-unbound-method -- wrapper rebinds via call
  const convert = GitArcStateConversion.convert;
  let attempts = 0;
  context.mock.method(GitArcStateConversion, "convert", async (target: WorkbenchGitRepository) => {
    attempts += 1;
    if (attempts === 1) throw new Error("cutover interrupted");
    return await convert.call(GitArcStateConversion, target);
  });
  setGitArcStateEnabled(true);
  try {
    await assert.rejects(layout.ensure(fixture.root, exclusive), /cutover interrupted/u);
    assert.match(failures.join("\n"), /cutover interrupted/u);
    await layout.ensure(fixture.root, exclusive);
    assert.ok(await repository.readRef(GIT_ARC_STATE_REF));
    assert.equal((await new WorkbenchGitCheckpointController().findActiveClaim(identity))?.phase, "active");
    await layout.ensure(fixture.root, exclusive);
    assert.deepEqual([leases, attempts], [3, 2]);
  } finally {
    setGitArcStateEnabled(false);
  }
});

test("a reloaded layout does not check a repository this process already checked", async context => {
  const { fixture } = await legacyRepository(context);
  context.mock.method(console, "info", () => {});
  let leases = 0;
  const exclusive = async (operation: () => Promise<void>) => { leases += 1; await operation(); };
  await new GitArcStorageLayout(resolveOwner).ensure(fixture.root, exclusive);
  await new GitArcStorageLayout(resolveOwner).ensure(fixture.root, exclusive);
  assert.equal(leases, 1);
});
