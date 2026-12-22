/* No exports. Protect in-process ref transactions: Git reads back exactly what they wrote, and anything Git must decide is handed back untouched. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import GitTestFixtureCache from "./GitTestFixtureCache";
import gitRepositoryFacts from "./git-repository-facts";
import commitGitRefTransaction, { type GitRefTransactionChange } from "./git-ref-transaction";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();
const OWN = "refs/worktree/workbench/test/own";
const SHARED = "refs/workbench/test/shared";

async function repository(context: TestContext) {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const root = fixture.root;
  const git = async (...args: string[]) => (await execute("git", args, { cwd: root, windowsHide: true })).stdout.trim();
  const blob = async (text: string) => {
    const child = execFile("git", ["hash-object", "-w", "--stdin"], { cwd: root, windowsHide: true });
    const output = new Promise<string>((resolve, reject) => {
      let stdout = "";
      child.stdout!.on("data", chunk => { stdout += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(stdout.trim()));
    });
    child.stdin!.end(text);
    return await output;
  };
  const facts = await gitRepositoryFacts(root);
  const commit = async (changes: GitRefTransactionChange[]) => await commitGitRefTransaction(root, process.env, facts, changes);
  const refs = async () => await git("for-each-ref", "--format=%(refname) %(objectname)", "refs/workbench", "refs/worktree/workbench");
  const locks = async () => (await fs.readdir(facts.gitDirectory, { recursive: true })).filter(file => file.endsWith(".lock"));
  return { blob, commit, facts, git, locks, refs, root };
}

test("updates and deletes land exactly as Git reads them, leaving no locks or empty folders", async (context) => {
  const { blob, commit, facts, git, locks, refs } = await repository(context);
  const [first, second] = [await blob("first\n"), await blob("second\n")];

  assert.equal(await commit([{ newValue: first, oldValue: null, ref: OWN }, { newValue: first, oldValue: null, ref: SHARED }]), true);
  assert.equal(await git("rev-parse", OWN), first);
  assert.equal(await git("rev-parse", SHARED), first);

  assert.equal(await commit([{ newValue: second, oldValue: first, ref: OWN }, { newValue: null, oldValue: first, ref: SHARED }]), true);
  assert.equal(await refs(), `${OWN} ${second}`);
  assert.deepEqual(await locks(), []);
  await assert.rejects(fs.stat(path.join(facts.commonDirectory, "refs", "workbench", "test")), { code: "ENOENT" });
});

const HANDED_BACK: Array<[string, (repo: Awaited<ReturnType<typeof repository>>, existing: string) => Promise<GitRefTransactionChange[]>]> = [
  ["a stale expected value", async (_repo, existing) => [{ newValue: existing, oldValue: "0".repeat(existing.length), ref: OWN }]],
  ["a lock another writer holds", async ({ facts }, existing) => {
    const lock = path.join(facts.gitDirectory, `${OWN}.lock`);
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, "");
    return [{ newValue: existing, ref: OWN }];
  }],
  ["a branch", async (_repo, existing) => [{ newValue: existing, ref: "refs/heads/elsewhere" }]],
  ["an existing reflog", async ({ facts }, existing) => {
    const reflog = path.join(facts.gitDirectory, "logs", OWN);
    await fs.mkdir(path.dirname(reflog), { recursive: true });
    await fs.writeFile(reflog, "");
    return [{ newValue: existing, ref: OWN }];
  }],
  ["a reference-transaction hook", async ({ facts }, existing) => {
    await fs.writeFile(path.join(facts.commonDirectory, "hooks", "reference-transaction"), "#!/bin/sh\n");
    return [{ newValue: existing, ref: OWN }];
  }],
  ["deleting a packed ref", async ({ git }, existing) => {
    await git("update-ref", SHARED, existing);
    await git("pack-refs", "--all");
    return [{ newValue: null, ref: SHARED }];
  }],
  ["a ref nested under another", async ({ git }, existing) => {
    await git("update-ref", SHARED, existing);
    return [{ newValue: existing, ref: `${SHARED}/inner` }];
  }],
  ["a missing object", async (_repo, existing) => [{ newValue: "1".repeat(existing.length), ref: OWN }]],
];

for (const [name, arrange] of HANDED_BACK) {
  test(`${name} goes to Git with every ref untouched`, async (context) => {
    const repo = await repository(context);
    const existing = await repo.blob("existing\n");
    const changes = await arrange(repo, existing);
    const before = await repo.refs();
    const heldLocks = await repo.locks();

    assert.equal(await repo.commit(changes), false);
    assert.equal(await repo.refs(), before);
    assert.deepEqual(await repo.locks(), heldLocks);
  });
}
