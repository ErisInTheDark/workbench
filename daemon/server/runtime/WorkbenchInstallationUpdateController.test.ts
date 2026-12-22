/* Exports: none; real Git tests protect installation pull admission, replay recovery and lifecycle ownership. */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { checkpointNamespace } from "workbench-shared/workbench/git/git-arc-storage";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "../lib/workbench/git/GitTestFixtureCache";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import WorkbenchInstallationUpdateController from "./WorkbenchInstallationUpdateController";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import { createWorktreeGitTransitions } from "../git/worktree-git-transitions";
import { INSTALLATION_REPAIR_JOURNAL_SEGMENTS, type InstallationRepairJournal } from "workbench-shared/workbench/installation-update";
import { randomUUID } from "node:crypto";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();
const GIT_CONFIG = [["user.name", "Workbench test"], ["user.email", "test@workbench.invalid"],
  ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const;

/** `repo` publishes to a bare `origin.git` that the installation checkout `local` was cloned from. */
const INSTALLATION_FIXTURE = {
  commits: [{ files: { "auxiliary.txt": "unchanged\n", "content.txt": "original\n" }, message: "content.txt" }],
  name: "installation-update-checkout",
  prepare: async ({ bundleRoot, runGit }) => {
    for (const [key, value] of GIT_CONFIG) await runGit(["config", key, value]);
    await runGit(["init", "--quiet", "--bare", "-b", "main", "origin.git"], { cwd: bundleRoot });
    await runGit(["remote", "add", "origin", path.join(bundleRoot, "origin.git")]);
    await runGit(["push", "--quiet", "-u", "origin", "HEAD"]);
    // `clone -c` stores the config before checkout, so the clone's files land with the line endings it keeps.
    await runGit(["clone", "--quiet", ...GIT_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "origin.git", "local"],
      { cwd: bundleRoot });
    return {};
  },
  revision: 2,
} satisfies GitTestFixtureSpec;

async function fixture(t: test.TestContext) {
  const copy = await fixtures.copyFresh(INSTALLATION_FIXTURE);
  t.after(() => copy.dispose());
  const temporary = { path: copy.bundleRoot };
  const origin = path.join(copy.bundleRoot, "origin.git");
  const remote = copy.root;
  const local = path.join(copy.bundleRoot, "local");
  const git = async (cwd: string, ...args: string[]) => (await execute("git", args, {
    cwd, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  })).stdout.trim();
  // The template's checkouts name the template's origin; each copy publishes to and pulls from its own. Copied files
  // carry new stat data, so the checkout re-records it as a fresh clone would have it.
  await Promise.all([
    git(remote, "remote", "set-url", "origin", origin),
    git(local, "remote", "set-url", "origin", origin).then(() => git(local, "update-index", "-q", "--refresh")),
  ]);
  const commit = async (cwd: string, filename: string, content: string, title = filename) => {
    await fs.writeFile(path.join(cwd, filename), content);
    await git(cwd, "add", filename);
    await git(cwd, "commit", "-m", title);
    return git(cwd, "rev-parse", "HEAD");
  };
  const transitions = createWorktreeGitTransitions(new WorkbenchThreadTransitionCoordinator());
  const warnings: string[] = [];
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: local, dataRoot: path.join(temporary.path, "data"),
    transitions, projectId: async () => null, log: entry => warnings.push(plainProcessLog(entry)),
    schedule: () => () => {}, watch: () => () => {},
  });
  t.after(() => controller.dispose());
  const incoming = async (filename: string, content: string) => {
    const sha = await commit(remote, filename, content);
    await git(remote, "push");
    return sha;
  };
  return { temporary, local, remote, git, commit, incoming, controller, transitions, warnings };
}

test("clean behind checkout pulls a fast-forward and detects incoming lockfile changes", async t => {
  const f = await fixture(t);
  const fromSha = await f.git(f.local, "rev-parse", "HEAD");
  const target = await f.incoming("pnpm-lock.yaml", "lockfileVersion: 9.0\n");
  await fs.writeFile(path.join(f.local, "auxiliary.txt"), "unrelated dirty\n");
  assert.equal((await f.controller.check()).state, "available");
  assert.equal(f.controller.read().lockfileChanged, true);
  const result = await f.controller.pull();
  assert.deepEqual(result, { fromSha, toSha: target, lockfileChanged: true });
  assert.equal(f.controller.read().state, "current");
  assert.equal(await fs.readFile(path.join(f.local, "auxiliary.txt"), "utf8"), "unrelated dirty\n");
});

test("divergent clean checkout rebases and preserves its local commit on upstream", async t => {
  const f = await fixture(t);
  await f.commit(f.local, "local.txt", "local\n", "local work");
  const upstream = await f.incoming("remote.txt", "remote\n");
  const prediction = await f.controller.check();
  assert.equal(prediction.state, "available");
  assert.equal(prediction.ahead, 1);
  assert.equal(prediction.behind, 1);
  const result = await f.controller.pull();
  assert.notEqual(result.fromSha, result.toSha);
  assert.equal(await f.git(f.local, "rev-parse", "HEAD^"), upstream);
  assert.equal(await f.git(f.local, "log", "-1", "--format=%s"), "local work");
  assert.equal(await fs.readFile(path.join(f.local, "local.txt"), "utf8"), "local\n");
});

test("divergent pull re-parents Workbench checkpoint refs onto the replayed commit", async t => {
  const f = await fixture(t);
  const local = await f.commit(f.local, "local.txt", "local\n", "local work");
  const tree = await f.git(f.local, "rev-parse", "HEAD^{tree}");
  const checkpoint = await f.git(f.local, "commit-tree", tree, "-p", local, "-m", "checkpoint");
  const repository = await WorkbenchGitRepository.open(f.local);
  await repository.updateRef(`${checkpointNamespace("thread")}/${checkpoint}`, checkpoint);
  await f.incoming("remote.txt", "remote\n");
  assert.equal((await f.controller.check()).state, "available");
  const result = await f.controller.pull();
  assert.notEqual(result.toSha, local);
  const [remapped] = await repository.listRefsWithValues(checkpointNamespace("thread"));
  assert.ok(remapped);
  assert.equal(await f.git(f.local, "rev-parse", `${remapped.value}^`), result.toSha);
});

test("divergent pull leaves unrelated staged and unstaged work exactly in place", async t => {
  const f = await fixture(t);
  await f.commit(f.local, "local.txt", "local\n", "local work");
  await f.incoming("remote.txt", "remote\n");
  await fs.writeFile(path.join(f.local, "auxiliary.txt"), "staged\n");
  await f.git(f.local, "add", "auxiliary.txt");
  await fs.writeFile(path.join(f.local, "content.txt"), "unstaged\n");
  assert.equal((await f.controller.check()).state, "available");
  await f.controller.pull();
  assert.equal(await f.git(f.local, "status", "--porcelain"), "M  auxiliary.txt\n M content.txt");
  assert.equal(await fs.readFile(path.join(f.local, "auxiliary.txt"), "utf8"), "staged\n");
  assert.equal(await fs.readFile(path.join(f.local, "content.txt"), "utf8"), "unstaged\n");
});

test("dirty incoming overlap refuses pull without changing HEAD or local content", async t => {
  const f = await fixture(t);
  const head = await f.git(f.local, "rev-parse", "HEAD");
  await fs.writeFile(path.join(f.local, "content.txt"), "dirty\n");
  await f.incoming("content.txt", "upstream\n");
  const prediction = await f.controller.check();
  assert.equal(prediction.state, "conflict");
  assert.deepEqual(prediction.conflicts, ["content.txt"]);
  await assert.rejects(f.controller.pull(), /not available/u);
  assert.equal(await f.git(f.local, "rev-parse", "HEAD"), head);
  assert.equal(await fs.readFile(path.join(f.local, "content.txt"), "utf8"), "dirty\n");
});

test("committed final-tree conflict is predicted before mutation", async t => {
  const f = await fixture(t);
  const head = await f.commit(f.local, "content.txt", "local\n");
  await f.incoming("content.txt", "upstream\n");
  const prediction = await f.controller.check();
  assert.equal(prediction.state, "conflict");
  assert.deepEqual(prediction.conflicts, ["content.txt"]);
  await assert.rejects(f.controller.pull(), /not available/u);
  assert.equal(await f.git(f.local, "rev-parse", "HEAD"), head);
});

test("replay-only conflict is predicted without touching HEAD or unrelated dirty work", async t => {
  const f = await fixture(t);
  await f.commit(f.local, "content.txt", "intermediate\n");
  const head = await f.commit(f.local, "content.txt", "original\n");
  await f.incoming("content.txt", "upstream\n");
  await fs.writeFile(path.join(f.local, "untracked.txt"), "keep me\n");
  await fs.writeFile(path.join(f.local, "auxiliary.txt"), "autostashed dirty\n");
  const prediction = await f.controller.check();
  assert.equal(prediction.state, "conflict");
  assert.deepEqual(prediction.conflicts, ["content.txt"]);
  await assert.rejects(f.controller.pull(), /not available/u);
  assert.equal(await f.git(f.local, "rev-parse", "HEAD"), head);
  assert.equal(await fs.readFile(path.join(f.local, "untracked.txt"), "utf8"), "keep me\n");
  assert.equal(await fs.readFile(path.join(f.local, "auxiliary.txt"), "utf8"), "autostashed dirty\n");
  assert.equal(await f.git(f.local, "status", "--porcelain"), "M auxiliary.txt\n?? untracked.txt");
});

test("check reports checkout HEAD and commit-count version through commits and pulls", async t => {
  const f = await fixture(t);
  const head = await f.git(f.local, "rev-parse", "HEAD");
  const version = Number(await f.git(f.local, "rev-list", "--count", "HEAD"));
  const initial = await f.controller.check();
  assert.equal(initial.head, head);
  assert.equal(initial.version, version);

  const localHead = await f.commit(f.local, "local.txt", "local\n", "local work");
  await f.controller.check();
  assert.equal(f.controller.read().head, localHead);
  assert.equal(f.controller.read().version, version + 1);

  await f.incoming("remote.txt", "remote\n");
  assert.equal((await f.controller.check()).state, "available");
  const result = await f.controller.pull();
  assert.equal(f.controller.read().head, result.toSha);
  assert.equal(f.controller.read().version, Number(await f.git(f.local, "rev-list", "--count", "HEAD")));
  assert.equal(f.controller.read().version, version + 2);
});

test("no upstream is unavailable without a network attempt or warning", async t => {
  const f = await fixture(t);
  const head = await f.git(f.local, "rev-parse", "HEAD");
  const version = Number(await f.git(f.local, "rev-list", "--count", "HEAD"));
  await f.git(f.local, "branch", "--unset-upstream");
  const result = await f.controller.check();
  assert.equal(result.state, "unavailable");
  assert.equal(result.reason, "no upstream");
  assert.equal(result.head, head);
  assert.equal(result.version, version);
  assert.deepEqual(f.warnings, []);
});

test("checkout version is null when git cannot read HEAD or its commit count", async t => {
  const f = await fixture(t);
  let fail: "head" | "version" | null = null;
  const warnings: string[] = [];
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: f.transitions,
    projectId: async () => null, log: entry => warnings.push(plainProcessLog(entry)),
    schedule: () => () => {}, watch: () => () => {},
    git: async args => {
      if (fail === "head" && args[0] === "rev-parse" && args[1] === "HEAD") {
        return { code: 128, stdout: "", stderr: "private git details" };
      }
      if (fail === "version" && args[0] === "rev-list" && args[1] === "--count" && args[2] === "HEAD") {
        return { code: 128, stdout: "", stderr: "private git details" };
      }
      const result = await execute("git", args, { cwd: f.local, windowsHide: true });
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    },
  });
  t.after(() => controller.dispose());
  fail = "head";
  const headFailed = await controller.check(false);
  assert.equal(headFailed.state, "current");
  assert.equal(headFailed.head, null);
  assert.equal(headFailed.version, null);
  fail = "version";
  const versionFailed = await controller.check(false);
  assert.equal(versionFailed.head, null);
  assert.equal(versionFailed.version, null);
  fail = null;
  const readable = await controller.check(false);
  assert.equal(readable.head, await f.git(f.local, "rev-parse", "HEAD"));
  assert.equal(readable.version, Number(await f.git(f.local, "rev-list", "--count", "HEAD")));
  assert.deepEqual(warnings, []);
});

test("pull waits for the worktree transition and rechecks dirt inside the lease", async t => {
  const f = await fixture(t);
  const head = await f.git(f.local, "rev-parse", "HEAD");
  await f.incoming("content.txt", "remote\n");
  assert.equal((await f.controller.check()).state, "available");
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const holding = f.transitions.run(f.local, async () => {
    entered();
    await gate;
    await fs.writeFile(path.join(f.local, "content.txt"), "new dirty\n");
  });
  await ready;
  const pulling = f.controller.pull();
  release();
  await holding;
  await assert.rejects(pulling, /not available/u);
  assert.equal(await f.git(f.local, "rev-parse", "HEAD"), head);
});

test("repair failure is read and dismissal preserves journal identity and requires done", async t => {
  const f = await fixture(t);
  const journalPath = path.join(f.temporary.path, "data", ...INSTALLATION_REPAIR_JOURNAL_SEGMENTS);
  await fs.mkdir(path.dirname(journalPath), { recursive: true });
  const journal: InstallationRepairJournal = {
    version: 1, id: randomUUID(), phase: "installing", fromSha: null, toSha: null,
    logPath: "repair.log", lastError: null, createdAt: 1, updatedAt: 1,
    failure: { at: 1, message: "install needed repair", logPath: "repair.log" },
  };
  await fs.writeFile(journalPath, JSON.stringify(journal));
  assert.deepEqual((await f.controller.check(false)).failure, journal.failure);
  await assert.rejects(f.controller.dismissFailure(), /not complete/u);
  assert.deepEqual(JSON.parse(await fs.readFile(journalPath, "utf8")), journal);
  await fs.writeFile(journalPath, JSON.stringify({ ...journal, phase: "done", future: { retained: true } }));
  await f.controller.dismissFailure();
  const saved: InstallationRepairJournal = JSON.parse(await fs.readFile(journalPath, "utf8"));
  assert.equal(saved.failure, null);
  assert.equal(saved.id, journal.id);
  assert.equal(saved.phase, "done");
  assert.deepEqual(JSON.parse(await fs.readFile(journalPath, "utf8")).future, { retained: true });
  assert.equal(f.controller.read().failure, null);
});

test("invalid repair journal warns without publishing rejected contents", async t => {
  const f = await fixture(t);
  const journalPath = path.join(f.temporary.path, "data", ...INSTALLATION_REPAIR_JOURNAL_SEGMENTS);
  await fs.mkdir(path.dirname(journalPath), { recursive: true });
  await fs.writeFile(journalPath, '{"secret":"private-value"}');
  assert.ok((await f.controller.check(false)).failure);
  assert.ok(f.warnings.length > 0);
  assert.ok(!f.warnings.join("\n").includes("private-value"));
  await assert.rejects(f.controller.dismissFailure());
  assert.equal(await fs.readFile(journalPath, "utf8"), '{"secret":"private-value"}');
});

test("journal repairs retain failure evidence without inventing dismissal authority", async t => {
  const f = await fixture(t);
  const journalPath = path.join(f.temporary.path, "data", ...INSTALLATION_REPAIR_JOURNAL_SEGMENTS);
  await fs.mkdir(path.dirname(journalPath), { recursive: true });
  const journal = {
    version: 1, id: randomUUID(), phase: "done", fromSha: null, toSha: null,
    logPath: "repair.log", lastError: null, createdAt: 1, updatedAt: 1,
    failure: { at: "old", message: "keep this evidence", logPath: "repair.log", future: "private-value" },
    future: "private-value",
  };
  for (const control of [{ phase: "future" }, { id: "invalid" }, { version: 2 }]) {
    const text = JSON.stringify({ ...journal, ...control });
    await fs.writeFile(journalPath, text);
    const failure = (await f.controller.check(false)).failure;
    assert.equal(failure?.message, journal.failure.message);
    assert.equal(failure?.logPath, journal.failure.logPath);
    await assert.rejects(f.controller.dismissFailure());
    assert.equal(await fs.readFile(journalPath, "utf8"), text);
  }
  await fs.writeFile(journalPath, '{"phase":');
  assert.ok((await f.controller.check(false)).failure);
  await assert.rejects(f.controller.dismissFailure());
  assert.equal(await fs.readFile(journalPath, "utf8"), '{"phase":');
  assert.ok(f.warnings.some(message => message.includes("failure.at")));
  assert.ok(!f.warnings.join("\n").includes("private-value"));
});

test("failed fetch stays unavailable through local recomputes and logs each failure once", async t => {
  const f = await fixture(t);
  await f.incoming("remote.txt", "new\n");
  const warnings: string[] = [];
  let fetchFails = true;
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: f.transitions,
    projectId: async () => null, log: entry => warnings.push(plainProcessLog(entry)),
    git: async args => {
      if (args[0] === "fetch" && fetchFails) return { code: 1, stdout: "", stderr: "private network details" };
      const result = await execute("git", args, { cwd: f.local, windowsHide: true });
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    },
  });
  t.after(() => controller.dispose());
  assert.equal((await controller.check()).state, "unavailable");
  assert.equal((await controller.check()).state, "unavailable");
  assert.equal((await controller.check(false)).state, "unavailable");
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0]?.includes("private network details"));
  fetchFails = false;
  assert.equal((await controller.check()).state, "available");
});

test("selected-project demand switches one schedule and survives overlapping observation owners", async t => {
  const f = await fixture(t);
  const id = ProjectIdSchema.parse("workbench");
  const identity = Promise.withResolvers<typeof id>();
  const schedules: Array<{ interval: number; stopped: boolean }> = [];
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: f.transitions,
    projectId: () => identity.promise, log: entry => assert.fail(entry.subject),
    watch: () => () => {},
    schedule: (_check, interval) => {
      const schedule = { interval, stopped: false };
      assert.ok(schedules.every(item => item.stopped));
      schedules.push(schedule);
      return () => { schedule.stopped = true; };
    },
  });
  t.after(() => controller.dispose());
  let selected = false;
  const first = controller.trackProjectDemand(projectId => selected && projectId === id);
  controller.start();
  assert.equal(schedules.at(-1)?.interval, 15 * 60 * 1000);
  selected = true;
  first.refresh();
  assert.equal(schedules.length, 1);
  const ready = Promise.withResolvers<void>();
  controller.subscribe(() => { if (controller.read().projectId === id) ready.resolve(); });
  identity.resolve(id);
  await ready.promise;
  assert.equal(schedules.at(-1)?.interval, 30_000);
  first.refresh();
  assert.equal(schedules.length, 2);
  const replacement = controller.trackProjectDemand(projectId => projectId === id);
  first.release();
  first.release();
  assert.equal(schedules.length, 2);
  replacement.release();
  assert.equal(schedules.at(-1)?.interval, 15 * 60 * 1000);
  await controller.dispose();
  assert.ok(schedules.every(item => item.stopped));
  first.refresh();
  assert.equal(schedules.length, 3);
});

test("start owns one injected schedule and watcher and disposal stops both", async t => {
  const f = await fixture(t);
  let schedules = 0, watchers = 0, stoppedSchedules = 0, stoppedWatchers = 0;
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: f.transitions,
    projectId: async () => null, log: entry => assert.fail(entry.subject),
    schedule: () => { schedules++; return () => { stoppedSchedules++; }; },
    watch: () => { watchers++; return () => { stoppedWatchers++; }; },
  });
  controller.start();
  controller.start();
  await controller.dispose();
  assert.deepEqual([schedules, watchers, stoppedSchedules, stoppedWatchers], [1, 1, 1, 1]);
  controller.start();
  assert.equal(schedules, 1);
});

test("disposal aborts a fetch that would never finish on its own", async t => {
  const f = await fixture(t);
  const fetching = Promise.withResolvers<void>();
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: f.transitions,
    projectId: async () => null, log: () => undefined,
    schedule: () => () => undefined, watch: () => () => undefined,
    git: async (args, signal) => {
      if (args[0] === "fetch") {
        fetching.resolve();
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      const result = await execute("git", args, { cwd: f.local, windowsHide: true });
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    },
  });
  controller.start();
  await fetching.promise;
  await controller.dispose();
});

test("a hung project lookup neither holds the worktree lease nor blocks disposal", async t => {
  const f = await fixture(t);
  const leases = new WorkbenchThreadTransitionCoordinator();
  const lookingUp = Promise.withResolvers<void>();
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: createWorktreeGitTransitions(leases),
    projectId: () => { lookingUp.resolve(); return new Promise<never>(() => {}); }, log: () => undefined,
    schedule: () => () => undefined, watch: () => () => undefined,
  });
  controller.start();
  await lookingUp.promise;
  assert.deepEqual(leases.snapshot().flatMap(({ holders }) => holders), []);
  await controller.dispose();
});

test("bursts coalesce without losing a scheduled fetch behind an active check", async t => {
  const f = await fixture(t);
  let tick!: () => void, changed!: () => void, release!: () => void, entered!: () => void, readAgain!: () => void;
  const firstFetch = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const secondRead = new Promise<void>(resolve => { readAgain = resolve; });
  let fetches = 0, reads = 0;
  const controller = new WorkbenchInstallationUpdateController({
    repoRoot: f.local, dataRoot: path.join(f.temporary.path, "data"), transitions: f.transitions,
    projectId: async () => { if (++reads === 2) readAgain(); return null; }, log: entry => assert.fail(entry.subject),
    schedule: callback => { tick = callback; return () => {}; },
    watch: callback => { changed = callback; return () => {}; },
    git: async args => {
      if (args[0] === "fetch") {
        fetches++;
        if (fetches === 1) { entered(); await gate; }
      }
      const result = await execute("git", args, { cwd: f.local, windowsHide: true });
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    },
  });
  controller.start();
  await firstFetch;
  changed();
  tick();
  changed();
  release();
  await secondRead;
  await controller.dispose();
  assert.equal(fetches, 2);
});
