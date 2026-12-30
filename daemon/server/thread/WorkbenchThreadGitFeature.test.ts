/*
 * No production exports. Tests protect thread Git validation, response compatibility, the user's approval gate on commits,
 * amends, submodule and worktree changes, worktree-wide transition serialization, and `wb git submodule` and
 * `wb git worktree` against real repositories, including a thread acting in its project's nested submodule while other
 * projects' folders stay refused.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import test, { type TestContext } from "node:test";

import { isPathWithinRoot } from "../lib/project-paths";
import { deriveBaseline } from "../lib/workbench/git/git-patch-baseline";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import type { WorkbenchThreadGitAmendRequest } from "../lib/workbench/git/WorkbenchThreadGit";
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { GitApprovalSubject, ThreadGitApprovalPorts } from "./thread-git-approval";
import WorkbenchThreadGitFeature, { findCommitThreadId, whileGitSignInMayWait } from "./WorkbenchThreadGitFeature";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import { createThreadStateTestDatabase } from "./workbench-thread-state-test-database";

const execFileAsync = promisify(execFile);

function threadGitIdentities() {
  const database = createThreadStateTestDatabase();
  for (const nativeId of ["thread-one", "thread-two", "thread-three"]) {
    database.admitThread(testProjectIds.project, `wb:${nativeId}`, "codex", nativeId);
  }
  return database.identities.threads;
}

test("finds one commit owner across permanent history and live proposal evidence", () => {
  const commit = "a".repeat(40);
  const proposal = {
    proposalId: "proposal", status: "committed" as const,
    summary: { committedSha: commit, description: "", mode: "commit" as const, title: "land change", totals: null },
  };
  const arc = {
    checkpointCommit: "b".repeat(40), claimedPaths: [], intentDescription: "", intentName: "lookup",
    phase: "resolved" as const, proposals: [proposal], stashedPaths: [], updatedAt: "2026-10-13T00:00:00.000Z",
  };
  assert.deepEqual(findCommitThreadId([
    { gitArc: arc, threadId: "thread-one" },
    { gitArc: arc, threadId: "thread-two" },
  ], [commit]), { kind: "ambiguous", threadIds: ["thread-one", "thread-two"] });
  assert.deepEqual(findCommitThreadId([
    { gitArc: arc, threadId: "thread-one" },
    { gitArc: arc, threadId: "thread-one" },
  ], [commit]), { kind: "found", threadId: "thread-one" });
  assert.deepEqual(findCommitThreadId(
    [{ gitArc: arc, threadId: "thread-one" }],
    ["c".repeat(40)],
  ), { kind: "missing" });
  assert.deepEqual(findCommitThreadId([{ gitArc: null, threadId: "thread-three" }], ["c".repeat(40)], ["thread-three"]),
    { kind: "found", threadId: "thread-three" });
  assert.deepEqual(findCommitThreadId([{ gitArc: arc, threadId: "thread-one" }], [commit], ["thread-three"]),
    { kind: "ambiguous", threadIds: ["thread-one", "thread-three"] });
  // A rewritten commit still finds the proposal accepted as one of the commits it was made from.
  assert.deepEqual(findCommitThreadId([{ gitArc: arc, threadId: "thread-one" }], ["d".repeat(40), commit]),
    { kind: "found", threadId: "thread-one" });
});

test("a commit's owner lookup names the turn at its author date and how to read it", async () => {
  const times: Array<[string, number]> = [];
  let turn: string | null = "turn-proposing";
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    selectionStore: {
      executeThreadGitSelection: async () => { throw new Error("Unexpected selection"); },
      findThreadGitCommitOwners: async () => ["thread-one"],
      readThreadStateProject: (async () => ({ records: [] })) as never,
    },
    readTurnAt: async (threadId, time) => { times.push([threadId, time]); return turn; },
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: testProjectIds.project } }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });
  const lookup = async () => await (await feature.executeRequest({ action: "thread", commit: "HEAD", cwd: process.cwd() })).text();

  const found = await lookup();
  assert.equal(found.split("\n")[0], "thread-one");
  assert.match(found, /Proposing turn: turn-proposing/u);
  assert.ok(found.includes("wb thread recall --thread thread-one --turn turn-proposing"), found);
  const head = await (await WorkbenchGitRepository.open(process.cwd())).readCommitAt("HEAD");
  assert.deepEqual(times[0], ["thread-one", Number.parseInt(head!.identity.authorDate, 10) * 1000]);

  turn = null;
  assert.equal(await lookup(), "thread-one\n");
});

/** The user's answer to every Git ask, recording what each ask showed and the grants Always wrote. */
function gitApprovals(decision: McpToolRequestDecision = "approve") {
  const asked: GitApprovalSubject[] = [];
  const held = new Set<string>();
  const gitApproval: ThreadGitApprovalPorts = {
    holds: async (_threadId, grant) => held.has(grant.action),
    grant: async (_threadId, grant) => { held.add(grant.action); },
    ask: async (_caller, subject) => { asked.push(subject); return decision; },
  };
  return { asked, held, ports: { gitApproval } };
}

const PREVIEWED_COMMIT = {
  branch: "refs/heads/main", head: "1".repeat(40), tree: "2".repeat(40),
  commit: { sha: null, title: "commit one", description: "", changes: [{ path: "src/one.ts", kind: "update" as const, additions: 1, deletions: 0 }] },
};

const UNUSED_PREVIEWS = {
  previewAmend: async () => { throw new Error("Unexpected amend"); },
  previewCommit: async () => PREVIEWED_COMMIT,
};

test("preserves thread Git selection and commit responses behind the daemon boundary", async () => {
  const commits: unknown[][] = [];
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async () => ({
      add: async () => ({ changedPaths: ["src/one.ts"], selectedPaths: ["src/one.ts"] }),
      amend: async () => { throw new Error("Unexpected amend"); },
      commit: async (...args) => {
        commits.push(args);
        return { commit: "a".repeat(40), committedPaths: ["src/one.ts"], selectedPaths: ["src/one.ts"] };
      },
      repoRoot: "C:/Git/Project",
      unstage: async () => ({ changedPaths: ["src/one.ts"], selectedPaths: [] }),
      ...UNUSED_PREVIEWS,
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });

  const selected = await feature.executeRequest({
    action: "add", cwd: "C:/Git/Project", paths: ["src/one.ts"], threadId: "thread-one",
  });
  assert.equal(selected.status, 200);
  assert.equal(await selected.text(), "Selected 1 file.\nThread selection (1):\n  src/one.ts\n");

  const { asked, ports } = gitApprovals();
  const committed = await feature.executeRequest({
    action: "commit", cwd: "C:/Git/Project", message: "commit one", threadId: "thread-one",
  }, ports);
  assert.deepEqual(asked.map(({ action, summary, commits: shown }) => ({ action, summary, shown })),
    [{ action: "commit", summary: "Commit to main", shown: [PREVIEWED_COMMIT.commit] }]);
  // The commit lands only the HEAD and tree the user saw.
  assert.deepEqual(commits, [["commit one", undefined, { head: PREVIEWED_COMMIT.head, tree: PREVIEWED_COMMIT.tree }]]);
  assert.equal(committed.status, 200);
  assert.match(await committed.text(), new RegExp(`^Committed ${"a".repeat(40)}\\nCommitted files \\(1\\):\\n  src/one\\.ts`, "u"));

  const invalid = await feature.executeRequest({ action: "commit", cwd: "C:/Git/Project" });
  assert.equal(invalid.status, 400);
  assert.match(JSON.stringify(await invalid.json()), /managed Workbench thread id is required/u);
});

test("gated Git actions land nothing the user did not allow", async () => {
  let committed = 0;
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async () => ({
      add: async () => ({ changedPaths: [], selectedPaths: [] }),
      amend: async () => { throw new Error("Unexpected amend"); },
      commit: async () => { committed += 1; return { commit: "a".repeat(40), committedPaths: [], selectedPaths: [] }; },
      repoRoot: "C:/Git/Project",
      unstage: async () => ({ changedPaths: [], selectedPaths: [] }),
      ...UNUSED_PREVIEWS,
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });
  const request = { action: "commit", cwd: "C:/Git/Project", message: "commit one", threadId: "thread-one" };

  const denied = await feature.executeRequest(request, gitApprovals("deny").ports);
  assert.equal(await denied.text(), "The user did not let this thread commit.\n");
  // Raw HTTP callers have nobody to ask, so the action refuses rather than skipping the ask.
  const unasked = await feature.executeRequest(request);
  assert.equal(unasked.status, 400);
  assert.equal(committed, 0);

  const always = gitApprovals("always");
  await feature.executeRequest(request, always.ports);
  await feature.executeRequest(request, always.ports);
  assert.equal(always.asked.length, 1);
  assert.equal(committed, 2);
});

test("amend requests forward identity rewrites and reject contradictory co-author changes", async () => {
  const requests: WorkbenchThreadGitAmendRequest[] = [];
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async () => ({
      add: async () => ({ changedPaths: [], selectedPaths: [] }),
      amend: async (request) => {
        requests.push(request);
        return {
          amendedCommit: "b".repeat(40),
          amendedCommits: [{ commit: "b".repeat(40), original: "1".repeat(40) }, { commit: "c".repeat(40), original: "2".repeat(40) }],
          commit: "c".repeat(40), committedPaths: [], rewrittenCommitCount: 2, selectedPaths: [],
        };
      },
      commit: async () => { throw new Error("Unexpected commit"); },
      repoRoot: "C:/Git/Project",
      unstage: async () => ({ changedPaths: [], selectedPaths: [] }),
      previewAmend: async () => ({ branch: "refs/heads/main", newHead: "c".repeat(40), commits: [], replaced: [] }),
      previewCommit: async () => { throw new Error("Unexpected commit"); },
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });
  const base = { action: "amend", cwd: "C:/Git/Project", threadId: "thread-one" };

  const amended = await feature.executeRequest({ ...base, author: "Ada <ada@example.com>", ranges: ["main..HEAD"] }, gitApprovals().ports);
  assert.equal(amended.status, 200);
  const text = await amended.text();
  assert.match(text, new RegExp(`Amended ${"1".repeat(40)} as ${"b".repeat(40)}\\nAmended ${"2".repeat(40)} as ${"c".repeat(40)}`, "u"));
  assert.doesNotMatch(text, /Committed files/u);
  assert.deepEqual(requests, [{
    author: "Ada <ada@example.com>", authorDate: undefined, coAuthors: undefined, commits: [], committer: undefined,
    committerDate: undefined, includeSelection: false, message: undefined, ranges: ["main..HEAD"],
  }]);

  const contradictory = await feature.executeRequest({ ...base, clearCoAuthors: true, coAuthors: ["Bo <bo@example.com>"] });
  assert.equal(contradictory.status, 400);
  assert.equal(requests.length, 1);
});

test("serializes sibling thread Git operations per worktree while unrelated worktrees proceed", async () => {
  const transitions = new WorkbenchThreadTransitionCoordinator();
  const events: string[] = [];
  let releaseFirst: () => void = () => {};
  let announceFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise<void>((resolve) => { announceFirst = resolve; });
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async ({ targetWorktree, threadId }) => ({
      add: async () => ({ changedPaths: [], selectedPaths: [] }),
      amend: async () => { throw new Error("Unexpected amend"); },
      commit: async () => {
        events.push(`${threadId}:start`);
        if (threadId === "wb:thread-one") {
          announceFirst();
          await firstGate;
        }
        events.push(`${threadId}:end`);
        return { commit: "a".repeat(40), committedPaths: [], selectedPaths: [] };
      },
      repoRoot: targetWorktree ?? "C:/Git/Project",
      unstage: async () => ({ changedPaths: [], selectedPaths: [] }),
      ...UNUSED_PREVIEWS,
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions,
  });
  const request = (threadId: string, targetWorktree?: string) => feature.executeRequest({
    action: "commit", cwd: "C:/Git/Project", message: threadId, ...(targetWorktree ? { targetWorktree } : {}), threadId,
  }, gitApprovals().ports);

  const first = request("thread-one");
  await firstStarted;
  const sibling = request("thread-two");
  const unrelated = request("thread-three", "D:/Git/Other");
  await unrelated;
  assert.deepEqual(events, ["wb:thread-one:start", "wb:thread-three:start", "wb:thread-three:end"]);

  releaseFirst();
  await Promise.all([first, sibling]);
  assert.deepEqual(events, [
    "wb:thread-one:start", "wb:thread-three:start", "wb:thread-three:end", "wb:thread-one:end", "wb:thread-two:start", "wb:thread-two:end",
  ]);
});

test("a Git network call reports a likely sign-in wait only once it runs long, then its end", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const reports: boolean[] = [];
  const report = async (waiting: boolean) => { reports.push(waiting); };
  assert.equal(await whileGitSignInMayWait(report, async () => "fast"), "fast");
  context.mock.timers.tick(60_000);
  assert.deepEqual(reports, []);
  let finish!: (value: string) => void;
  const slow = whileGitSignInMayWait(report, () => new Promise<string>((resolve) => { finish = resolve; }));
  context.mock.timers.tick(29_999);
  assert.deepEqual(reports, []);
  context.mock.timers.tick(1);
  assert.deepEqual(reports, [true]);
  finish("slow");
  assert.equal(await slow, "slow");
  assert.deepEqual(reports, [true, false]);
});

/** A containing checkout and an upstream repository on disk, with a feature whose claims are `claimed` and whose user answers yes. */
async function submoduleWorld(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-submodule-tool-");
  context.after(async () => await temporary.dispose());
  const root = await realpath(temporary.path);
  const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  const configure = async (repo: string) => {
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) await git(repo, "config", key!, value!);
  };
  const init = async (repo: string) => {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await configure(repo);
  };
  const upstream = path.join(root, "upstream");
  await init(upstream);
  await writeFile(path.join(upstream, "dom.rs"), "upstream\n", "utf8");
  await git(upstream, "add", "dom.rs");
  await git(upstream, "commit", "-q", "-m", "release one");
  const wrapper = path.join(root, "wrapper");
  await init(wrapper);
  await git(wrapper, "commit", "-q", "--allow-empty", "-m", "start");
  const claimed: string[] = [];
  /** Folders the catalogue names as another project, and which of those are nested roots of the wrapper's project. */
  const foreign: string[] = [];
  const nestedRoots: string[] = [];
  const rediscovered: string[] = [];
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    resolveProjectFromCwd: async cwd => ({
      cwd, project: { id: foreign.some(folder => isPathWithinRoot(cwd, folder)) ? testProjectIds.other : testProjectIds.project },
    }),
    inNestedRoot: async (projectId, folder) => projectId === testProjectIds.project && nestedRoots.some(root => isPathWithinRoot(folder, root)),
    transitions: new WorkbenchThreadTransitionCoordinator(),
    integrations: { listClaims: async () => [], waitForClaims: async () => assert.fail("no claim waits here") },
    submodules: {
      checkClaims: async (_cwd, _threadId, paths) => ({ claimedPaths: paths.filter(candidate => claimed.some(held => path.resolve(held) === path.resolve(candidate))) }),
    },
    rediscover: async (rootPath: string) => { rediscovered.push(rootPath); },
  });
  const run = async (cwd: string, body: Record<string, unknown>, ports = gitApprovals().ports) =>
    await feature.executeRequest({ cwd, threadId: "thread-one", ...body }, ports);
  /** Registers `vendor/blitz` in the wrapper as a patch-mode submodule of upstream, pinned at upstream's HEAD with `patch`. */
  const recordBlitz = async (patch: string) => {
    const nested = path.join(wrapper, "vendor", "blitz");
    await git(root, "clone", "-q", upstream, nested);
    await configure(nested);
    const pin = await git(nested, "rev-parse", "HEAD");
    await writeFile(path.join(wrapper, ".gitmodules"), `[submodule "blitz"]\n\tpath = vendor/blitz\n\turl = ${upstream.replace(/\\/gu, "/")}\n\tworkbench-patch = vendor/patches/blitz.patch\n`, "utf8");
    await mkdir(path.join(wrapper, "vendor", "patches"), { recursive: true });
    await writeFile(path.join(wrapper, "vendor", "patches", "blitz.patch"), patch, "utf8");
    await git(wrapper, "add", ".gitmodules", "vendor/patches/blitz.patch");
    await git(wrapper, "update-index", "--add", "--cacheinfo", `160000,${pin},vendor/blitz`);
    await git(wrapper, "commit", "-q", "-m", "add blitz");
    return { nested, pin };
  };
  /** Registers `vendor/dom` in the wrapper as a commits-mode submodule of upstream, detached at its pin like Git leaves one. */
  const recordDom = async () => {
    const nested = path.join(wrapper, "vendor", "dom");
    await git(root, "clone", "-q", upstream, nested);
    await configure(nested);
    await git(nested, "checkout", "-q", "--detach");
    await writeFile(path.join(wrapper, ".gitmodules"), `[submodule "dom"]\n\tpath = vendor/dom\n\turl = ${upstream.replace(/\\/gu, "/")}\n`, "utf8");
    await git(wrapper, "add", ".gitmodules");
    await git(wrapper, "update-index", "--add", "--cacheinfo", `160000,${await git(nested, "rev-parse", "HEAD")},vendor/dom`);
    await git(wrapper, "commit", "-q", "-m", "add dom");
    return nested;
  };
  return { git, init, upstream, wrapper, claimed, foreign, nestedRoots, rediscovered, run, recordBlitz, recordDom };
}

const PATCHED_DOM = "diff --git a/dom.rs b/dom.rs\n--- a/dom.rs\n+++ b/dom.rs\n@@ -1 +1 @@\n-upstream\n+patched\n";

/** A checked-out file's text, whatever line endings the machine's Git config checks out. */
async function checkedOut(file: string) {
  return (await readFile(file, "utf8")).replace(/\r\n/gu, "\n");
}

test("adding a submodule needs claims on what it changes and the user's yes, then clones it and registers its keep mode", async (context) => {
  const world = await submoduleWorld(context);
  const add = { action: "submodule", operation: "add", url: world.upstream, path: "vendor/blitz", patch: "vendor/patches/blitz.patch" };
  const unclaimed = await world.run(world.wrapper, add);
  assert.match(JSON.stringify(await unclaimed.json()), /Claim \.gitmodules and vendor[\\/]+blitz first/u);
  world.claimed.push(path.join(world.wrapper, ".gitmodules"), path.join(world.wrapper, "vendor", "blitz"));
  const denied = await world.run(world.wrapper, add, gitApprovals("deny").ports);
  assert.equal(await denied.text(), "The user did not let this thread change submodules.\n");
  await assert.rejects(readFile(path.join(world.wrapper, ".gitmodules"), "utf8"));

  const added = await (await world.run(world.wrapper, add)).text();
  assert.match(added, /Propose \.gitmodules and vendor\/blitz/u);
  assert.match(added, /wb git submodule sync vendor\/blitz/u);
  assert.equal(await world.git(path.join(world.wrapper, "vendor", "blitz"), "rev-parse", "HEAD"), await world.git(world.upstream, "rev-parse", "HEAD"));
  assert.equal(await world.git(world.wrapper, "config", "--file", ".gitmodules", "submodule.vendor/blitz.workbench-patch"), "vendor/patches/blitz.patch");
  assert.equal(await world.git(world.wrapper, "config", "--file", ".gitmodules", "submodule.vendor/blitz.url"), world.upstream);
});

test("sync moves a patch-mode submodule onto the baseline its containing checkout records, and populates empty ones at their pins", async (context) => {
  const world = await submoduleWorld(context);
  const { nested, pin } = await world.recordBlitz(PATCHED_DOM);
  const synced = await (await world.run(world.wrapper, { action: "submodule", operation: "sync" })).text();
  assert.match(synced, /^blitz: Moved workbench\/patch/u);
  assert.equal(await world.git(nested, "symbolic-ref", "HEAD"), "refs/heads/workbench/patch");
  assert.equal(await world.git(nested, "rev-parse", "HEAD"), await deriveBaseline(new WorkbenchGitRepository(nested), pin, Buffer.from(PATCHED_DOM)));
  assert.equal(await checkedOut(path.join(nested, "dom.rs")), "patched\n");
  assert.equal(await (await world.run(world.wrapper, { action: "submodule", operation: "sync" })).text(), "blitz: already builds on its patch.\n");

  // A fresh clone without its submodules gets them back at the recorded pin.
  const copy = path.join(path.dirname(world.wrapper), "copy");
  await world.git(path.dirname(world.wrapper), "clone", "-q", world.wrapper, copy);
  const { asked, ports } = gitApprovals();
  const populated = await (await world.run(copy, { action: "submodule", operation: "sync" }, ports)).text();
  assert.deepEqual(asked.map(({ action, summary }) => ({ action, summary })), [{ action: "submodule", summary: "populate vendor/blitz from their urls" }]);
  assert.match(populated, new RegExp(`blitz: populated at ${pin.slice(0, 12)}\\.\\nblitz: Moved workbench/patch`, "u"));
  assert.equal(await checkedOut(path.join(copy, "vendor", "blitz", "dom.rs")), "patched\n");
});

test("updating a patch-mode pin carries the patch onto the new upstream commit and records both as a bump once applied", async (context) => {
  const world = await submoduleWorld(context);
  const { nested } = await world.recordBlitz(PATCHED_DOM);
  await (await world.run(world.wrapper, { action: "submodule", operation: "sync" })).text();
  await writeFile(path.join(world.upstream, "readme.md"), "two\n", "utf8");
  await world.git(world.upstream, "add", "readme.md");
  await world.git(world.upstream, "commit", "-q", "-m", "release two");
  const next = await world.git(world.upstream, "rev-parse", "HEAD");

  const started = await (await world.run(world.wrapper, { action: "submodule", operation: "update", path: "vendor/blitz", to: "main" })).text();
  assert.match(started, /Ready: workbench\/patch moves/u);
  const applied = await (await world.run(nested, { action: "integrate", operation: "apply" })).text();
  assert.doesNotMatch(applied, /Warning/u);
  assert.equal(await world.git(world.wrapper, "rev-parse", "HEAD:vendor/blitz"), next);
  const patch = Buffer.from(await world.git(world.wrapper, "show", "HEAD:vendor/patches/blitz.patch") + "\n");
  assert.equal(await world.git(nested, "rev-parse", "HEAD"), await deriveBaseline(new WorkbenchGitRepository(nested), next, patch));
  assert.deepEqual([await checkedOut(path.join(nested, "dom.rs")), await checkedOut(path.join(nested, "readme.md"))], ["patched\n", "two\n"]);
});

test("a thread re-pins a commits-mode submodule from its containing checkout and finishes inside it, while other projects' folders stay refused", async (context) => {
  const world = await submoduleWorld(context);
  const nested = await world.recordDom();
  world.foreign.push(nested, world.upstream);
  world.nestedRoots.push(nested);
  await writeFile(path.join(world.upstream, "readme.md"), "two\n", "utf8");
  await world.git(world.upstream, "add", "readme.md");
  await world.git(world.upstream, "commit", "-q", "-m", "release two");
  const next = await world.git(world.upstream, "rev-parse", "HEAD");
  const caller = { threadId: "wb:thread-one" };

  const started = await (await world.run(world.wrapper, { ...caller, action: "submodule", operation: "update", path: "vendor/dom", to: "origin/main" })).text();
  assert.match(started, /Ready: detached HEAD moves/u);
  const applied = await (await world.run(nested, { ...caller, action: "integrate", operation: "apply" })).text();
  assert.doesNotMatch(applied, /Warning/u);
  assert.equal(await world.git(nested, "rev-parse", "HEAD"), next);
  assert.equal(await world.git(world.wrapper, "rev-parse", "HEAD:vendor/dom"), next);

  const refused = await world.run(world.upstream, { ...caller, action: "integrate", operation: "view" });
  assert.match(JSON.stringify(await refused.json()), /does not belong to the requested project/u);
});

test("removing a submodule refuses while it holds uncommitted work, then takes its checkout and section", async (context) => {
  const world = await submoduleWorld(context);
  const { nested } = await world.recordBlitz("");
  world.claimed.push(path.join(world.wrapper, ".gitmodules"), nested);
  await writeFile(path.join(nested, "dom.rs"), "edited\n", "utf8");
  const refused = await world.run(world.wrapper, { action: "submodule", operation: "remove", path: "vendor/blitz" });
  assert.match(JSON.stringify(await refused.json()), /Nothing removed: blitz has uncommitted changes/u);
  await world.git(nested, "checkout", "--", "dom.rs");

  const removed = await (await world.run(world.wrapper, { action: "submodule", operation: "remove", path: "vendor/blitz" })).text();
  assert.match(removed, /vendor\/patches\/blitz\.patch is an ordinary file now/u);
  await assert.rejects(readFile(path.join(nested, "dom.rs"), "utf8"));
  await assert.rejects(readFile(path.join(world.wrapper, ".gitmodules"), "utf8"));
});

test("worktree adds and removals wait for the user's yes, refuse removing the folder the command runs in, and re-catalogue both", async (context) => {
  const world = await submoduleWorld(context);
  const target = path.join(world.wrapper, "wrapper+lab");
  const add = { action: "worktree", operation: "add", path: target, branch: "lab", create: true };
  const denied = gitApprovals("deny");
  assert.equal(await (await world.run(world.wrapper, add, denied.ports)).text(), "The user did not let this thread change worktrees.\n");
  assert.equal(denied.asked[0]?.action, "worktree");
  await assert.rejects(readFile(path.join(target, ".git"), "utf8"));

  assert.match(await (await world.run(world.wrapper, add)).text(), /^Opened lab at /u);
  assert.equal(await world.git(target, "symbolic-ref", "--short", "HEAD"), "lab");
  assert.equal(await world.git(world.wrapper, "status", "--porcelain"), "");
  const refused = await world.run(target, { action: "worktree", operation: "remove", path: "." });
  assert.match(JSON.stringify(await refused.json()), /Nothing removed: this command runs inside/u);

  assert.match(await (await world.run(world.wrapper, { action: "worktree", operation: "remove", path: target })).text(), /branch lab stays/u);
  await assert.rejects(readFile(path.join(target, ".git"), "utf8"));
  assert.equal(await world.git(world.wrapper, "rev-parse", "--verify", "lab"), await world.git(world.wrapper, "rev-parse", "HEAD"));
  assert.deepEqual(world.rediscovered, [target, target]);
});

test("a failing sign-in wait report never fails the Git call", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const logged = context.mock.method(console, "error", () => {});
  let finish!: (value: string) => void;
  const call = whileGitSignInMayWait(async () => { throw new Error("state unavailable"); },
    () => new Promise<string>((resolve) => { finish = resolve; }));
  context.mock.timers.tick(30_000);
  finish("pushed");
  assert.equal(await call, "pushed");
  assert.equal(logged.mock.callCount(), 2);
});
