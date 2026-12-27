/*
 * Exports:
 * - No production exports; tests protect workspace Git arc routing, projection, rollback, process documents, nested
 *   repository roots (including submodule acceptance recording pins) and machine root claims.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { z } from "workbench-shared/schema";

import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import type WorkbenchGitCheckpointController from "../lib/workbench/git/WorkbenchGitCheckpointController";
import type { GitArcLifecycleState } from "../lib/workbench/git/WorkbenchGitCheckpointController";
import { WorkbenchGitArcLifecycleStateSchema, WorkbenchGitArcPlanStateSchema } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import { renderGitArcOutput } from "../lib/workbench/cli/git-arc-output";
import WorkbenchWorkspaceGitArcController from "./WorkbenchWorkspaceGitArcController";
import type { WorkbenchGitClaimSnapshot } from "../stats/git-claim-observation";
import { applyGitClaimChanges, type GitArcClaimChanges } from "workbench-shared/workbench/git/git-arc-state";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { GitArcStatusSchema } from "workbench-shared/workbench/git/git-arc-status";
import { GitCheckpointRequestSchema } from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcScopeClaimsResponseSchema } from "workbench-shared/workbench/git/git-arc-scope-response";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import OpenCodeToolsController from "../providers/opencode/OpenCodeToolsController";
import WorkbenchGitCheckpointControllerImpl from "../lib/workbench/git/WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import { ensureMachineGitWorktree } from "../lib/workbench/git/machine-git-worktrees";
import { daemonWorkspaceRoot } from "../lib/daemon-workspace-paths";
import { withNestedGitRoots, type NestedGitRoot, type NestedGitSubmoduleKeep } from "./nested-git-roots";
import { deriveBaseline } from "../lib/workbench/git/git-patch-baseline";

const execFileAsync = promisify(execFile);
const ScopeMembersSchema = z.object({ members: z.array(z.object({ phase: z.string() })) });

test("workspace status qualifies recovery facts and keeps roots with no lifecycle", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const calls: string[] = [];
  const controller = new WorkbenchWorkspaceGitArcController({
    ...local,
    async readStatus(input: { cwd: string }) {
      calls.push(input.cwd);
      return {
        pending: [], accepted: [], dirtyClaims: ["one.ts"], cleanClaims: [], stashedClaims: [], unclaimedDirt: ["loose.ts"],
        baselineClaims: ["sealed.ts"],
        recovery: [{ paths: ["old.ts"], headMovement: "same", commits: [], omittedCommits: 0,
          comparison: [{ path: "old.ts", additions: 1, deletions: 0, kind: "update", binary: false }] }],
        unavailableRecovery: [],
      };
    },
  } as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async root => root);
  const result = GitArcStatusSchema.parse(await controller.execute(project, {
    action: "arcStatus", cwd: project.cwd, threadId: "thread-one", full: [],
  }));
  assert.equal(calls.length, 2);
  assert.deepEqual(result.dirtyClaims, ["api:one.ts", "web:one.ts"]);
  assert.deepEqual(result.unclaimedDirt, ["api:loose.ts", "web:loose.ts"]);
  assert.equal(result.baselineClaims, undefined);
  assert.deepEqual(result.recovery.flatMap(value => value.comparison.map(change => change.path)), ["api:old.ts", "web:old.ts"]);
  const expanded = GitArcStatusSchema.parse(await controller.execute(project, {
    action: "arcStatus", cwd: project.cwd, threadId: "thread-one", full: ["baseline"],
  }));
  assert.deepEqual(expanded.baselineClaims, ["api:sealed.ts", "web:sealed.ts"]);
});

test("a subagent's family reaches every plan, seal and build view across repositories", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(local as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async (root) => root);
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  const stackFamily = { childThreadIds: ["child-one"], parentThreadId: "parent-one" };
  const seen: Array<[string, unknown]> = [];
  const capture = (name: "createPlan" | "createAndStartPlan" | "editPlanClaims" | "readClaimView" | "readHeldPaths") => {
    Object.assign(local, { [name]: async (input: { cwd: string; stackParentThreadId?: string | null }) => {
      seen.push([name, input.stackParentThreadId]);
      return { checkpointCommit: "c", checkpointRef: "r", kind: "plan", plannedPaths: [], repoRoot: input.cwd, scopePaths: [] };
    } });
  };
  (["createPlan", "createAndStartPlan", "editPlanClaims", "readClaimView", "readHeldPaths"] as const).forEach(capture);
  Object.assign(local, { prepareStackOperation: async (_input: unknown, operation: { stackChildThreadIds?: readonly string[] }) => {
    seen.push(["stack", operation.stackChildThreadIds]);
    return null;
  } });
  const plan = { ...identity, adoptPaths: [], intentDescription: "", intentName: "work", paths: [], roots: [] };
  await controller.execute(project, { ...plan, action: "plan" }, { stackFamily }).catch(() => {});
  await controller.execute(project, { ...plan, action: "planStart" }, { stackFamily }).catch(() => {});
  await controller.execute(project, {
    ...identity, action: "planClaims", inherit: false, start: false, intentName: "work", addPaths: [], removePaths: [], adoptPaths: [], roots: [],
  }, { stackFamily }).catch(() => {});
  await controller.execute(project, { ...identity, action: "arcTree", include: "live", paths: [] }, { stackFamily }).catch(() => {});
  await controller.execute(project, { ...identity, action: "arcHeld", contents: false, include: "live" }, { stackFamily }).catch(() => {});
  await controller.execute(project, { ...identity, action: "arcStack", title: "layer" }, { stackFamily }).catch(() => {});
  for (const name of ["createPlan", "createAndStartPlan", "editPlanClaims", "readClaimView", "readHeldPaths"]) {
    assert.deepEqual(seen.find(([called]) => called === name)?.[1], "parent-one", name);
  }
  assert.deepEqual(seen.find(([called]) => called === "stack")?.[1], ["child-one"]);
});

test("proposal lookup never mistakes unexpected missing-data errors for an absent proposal", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(local as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async (root) => root);
  const failure = new Error("proposal metadata missing");
  let reads = 0;
  local.getProposal = async () => { reads += 1; throw failure; };
  await assert.rejects(controller.execute(project, {
    action: "proposalState", cwd: project.cwd, threadId: "thread-one", proposalId: "proposal-one", includeNewer: false,
  }), (error) => error === failure);
  assert.equal(reads, 1);
});

test("inherited scope revisions retain unmentioned repositories and qualify exact removals", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(local as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async (root) => root);
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  await controller.execute(project, {
    ...identity, action: "planClaims", inherit: false, start: false, intentName: "shared change",
    addPaths: [], removePaths: [], adoptPaths: [],
    roots: [
      { rootId: "api", addPaths: ["old.ts"], removePaths: [], adoptPaths: [] },
      { rootId: "web", addPaths: ["kept.ts"], removePaths: [], adoptPaths: [] },
    ],
  });
  await controller.execute(project, {
    ...identity, action: "planClaims", inherit: true, start: false,
    addPaths: ["api:new.ts"], removePaths: ["api:old.ts"], adoptPaths: [], roots: [],
  });
  const scope = await controller.execute(project, { ...identity, action: "arcScope" }) as { plannedPaths: string[]; claimedPaths: string[] };
  assert.deepEqual([...scope.plannedPaths].sort(), ["api:new.ts", "web:kept.ts"]);
  assert.deepEqual(scope.claimedPaths, []);
  assert.deepEqual((scope as { repositoryScopes?: Array<{ repoRoot: string; claimedPaths: string[] }> }).repositoryScopes?.map(
    entry => ({ ...entry, repoRoot: path.resolve(entry.repoRoot) }),
  ), [
    { repoRoot: path.resolve("C:/repo/api"), claimedPaths: [] },
    { repoRoot: path.resolve("C:/repo/web"), claimedPaths: [] },
  ]);
  assert.deepEqual(local.snapshotCalls, []);
  assert.deepEqual(local.claimEditCalls.at(-2)?.removePaths, [path.resolve("C:/repo/api/old.ts")]);
  await Promise.all(project.project.roots.map(root => local.startArc({ cwd: root.root })));
  const active = GitArcScopeClaimsResponseSchema.parse(await controller.execute(project, { ...identity, action: "arcScope" }));
  assert.deepEqual(active.map(entry => ({ ...entry, repoRoot: path.resolve(entry.repoRoot) })), [
    { repoRoot: path.resolve("C:/repo/api"), claimedPaths: ["new.ts"] },
    { repoRoot: path.resolve("C:/repo/web"), claimedPaths: ["kept.ts"] },
  ]);
  assert.deepEqual(local.snapshotCalls, []);
});

test("repositories without workspace plan scope never block the repositories a request names", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(local as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async (root) => root);
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  const root = (rootId: string, addPaths: string[]) => ({ rootId, addPaths, removePaths: [], adoptPaths: [] });
  const planClaims = (change: { inherit?: boolean; start?: boolean; roots?: ReturnType<typeof root>[] }) => controller.execute(project, {
    ...identity, action: "planClaims", inherit: false, start: false, intentName: "web work",
    addPaths: [], removePaths: [], adoptPaths: [], roots: [], ...change,
  });
  const arcClaims = (addPaths: string[]) => controller.execute(project, {
    ...identity, action: "arcClaims", inherit: true, addPaths, removePaths: [], adoptPaths: [], roots: [],
  });

  await planClaims({ roots: [root("api", ["old.ts"])] });
  await planClaims({ roots: [root("web", ["one.ts"])] });
  assert.deepEqual((await local.findPlanState({ cwd: "C:/repo/api" }))?.scopePaths, [], "a non-inherited plan replaces scope it omits");
  const republished = local.claimEditCalls.length;
  await planClaims({ roots: [root("web", ["one.ts"])] });
  assert.deepEqual(local.claimEditCalls.slice(republished).map(({ cwd }) => cwd), ["C:/repo/web"]);

  await controller.execute(project, { ...identity, action: "arcStart", refs: [] });
  assert.deepEqual(local.startCalls, ["C:/repo/web"]);
  await arcClaims(["web:two.ts"]);
  assert.deepEqual(local.arcClaimEditCalls, ["C:/repo/web"]);
  await planClaims({ inherit: true, start: true });
  assert.deepEqual(local.startCalls, ["C:/repo/web", "C:/repo/web"]);

  await arcClaims(["api:new.ts"]);
  assert.deepEqual((await local.findLifecycleState({ ...identity, cwd: "C:/repo/api" }))?.claimedPaths, ["new.ts"]);

  const replaced = local.claimEditCalls.length;
  await planClaims({ start: true, roots: [root("web", ["three.ts"])] });
  assert.deepEqual(local.claimEditCalls.slice(replaced).map(({ cwd, start }) => ({ cwd, start })), [
    { cwd: "C:/repo/api", start: false },
    { cwd: "C:/repo/web", start: true },
  ]);
});

test("arc claims join a repository with no arc state while another repository holds an empty plan", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  project.project.roots.push({ id: "docs", name: "Docs", root: "C:/repo/docs", rootPath: "C:/repo/docs" });
  const controller = new WorkbenchWorkspaceGitArcController(local as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async (root) => root);
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  await local.createPlan({ ...identity, cwd: "C:/repo/api", intentDescription: "", intentName: "web work", paths: [] });
  await local.createPlan({ ...identity, cwd: "C:/repo/web", intentDescription: "", intentName: "web work", paths: ["C:/repo/web/one.ts"] });
  await local.startArc({ cwd: "C:/repo/web" });

  await controller.execute(project, {
    ...identity, action: "arcClaims", inherit: true, addPaths: ["docs:guide.md"], removePaths: [], adoptPaths: [], roots: [],
  });
  assert.deepEqual(local.claimEditCalls.map(({ cwd }) => cwd), ["C:/repo/docs"]);
  assert.deepEqual(local.arcClaimEditCalls, ["C:/repo/web"]);
  assert.deepEqual((await local.findLifecycleState({ ...identity, cwd: "C:/repo/docs" }))?.claimedPaths, ["guide.md"]);
});

class FakeLocalGitArcController {
  readonly arcClaimEditCalls: string[] = [];
  readonly claimEditCalls: Array<GitArcClaimChanges & { cwd: string; start?: boolean }> = [];
  readonly blockedRoots = new Set<string>();
  readonly claimPresenceCalls: string[] = [];
  readonly collisionCalls: Array<{ checkpointCommit?: string; cwd: string }> = [];
  readonly compareCalls: Array<{ cwd: string; ref?: string }> = [];
  readonly compareSnapshots: object[] = [];
  readonly dirtyRoots = new Set<string>();
  readonly dirtSnapshots: object[] = [];
  readonly diffContents = new Map<string, string>();
  readonly unclaimedDirt = new Map<string, string[]>();
  readonly lifecycleFindCalls: string[] = [];
  readonly lifecycleListCalls: string[] = [];
  readonly proposalDetailCalls: string[] = [];
  readonly snapshotCalls: string[] = [];
  readonly stashFailureRoots = new Set<string>();
  readonly unstashFailureRoots = new Set<string>();
  readonly stashCalls: string[] = [];
  readonly unstashCalls: string[] = [];
  readonly restashCalls: string[] = [];
  readonly discardFailureRoots = new Set<string>();
  readonly discardCalls: string[] = [];
  readonly undoDiscardCalls: string[] = [];
  readonly adoptionFailureRoots = new Set<string>();
  readonly adoptionCalls: string[] = [];
  readonly preparedAdoptions: Array<{ cwd: string; transferStash?: boolean }> = [];
  readonly undoAdoptionCalls: string[] = [];
  readonly transferFailureRoots = new Set<string>();
  readonly transferCalls: Array<{ cwd: string; paths: string[] }> = [];
  readonly preparedTransfers: Array<{ cwd: string; transferStash?: boolean }> = [];
  readonly undoTransferCalls: string[] = [];
  readonly planTransfers = new Map<string, { selectedPaths: string[]; editsPlan: boolean }>();
  readonly planTransferInputs: Array<{ addPaths: string[]; cwd: string; removePaths: string[] }> = [];
  readonly preparedPlanEdits: Array<{ addPaths: string[]; removePaths: string[] }> = [];
  readonly startCalls: string[] = [];
  private nextProposal = 0;
  private readonly plans = new Map<string, { checkpointCommit: string; intentDescription: string; intentName: string; scopePaths: string[]; threadId: string; updatedAt: string }>();
  private readonly proposals = new Map<string, { cwd: string; paths: string[]; proposalId: string }>();
  private readonly states = new Map<string, {
    checkpointCommit: string; claimedPaths: string[]; intentDescription: string; intentName: string;
    phase: "active" | "stashed"; proposals: GitArcLifecycleState["proposals"]; stashedPaths?: string[];
    stackLayers?: GitArcLifecycleState["stackLayers"]; threadId: string; updatedAt: string; pendingPlan?: boolean;
  }>();

  sealProposals(root: string, proposalIds: string[], claimedPaths?: string[]) {
    const state = this.states.get(root);
    if (!state) throw new Error("Missing fake arc.");
    this.states.set(root, { ...state, claimedPaths: claimedPaths ?? state.claimedPaths,
      stackLayers: [{ layerId: "layer", proposalIds, sealedAt: "2026-08-24T00:00:00.000Z", title: "layer" }] });
  }

  markPendingPlan(root: string) {
    const state = this.states.get(root);
    if (!state) throw new Error("Missing fake arc.");
    this.states.set(root, { ...state, pendingPlan: true });
  }

  async readScope(input: { cwd: string }) {
    const active = this.states.get(input.cwd);
    const plan = this.plans.get(input.cwd);
    if (!active && !plan) return null;
    return {
      checkpointCommit: (active ?? plan)!.checkpointCommit,
      intentName: (active ?? plan)!.intentName,
      phase: active?.phase === "stashed" ? "stashed" as const
        : active ? active.pendingPlan ? "plan" as const : "active" as const : "plan" as const,
      claimedPaths: active?.claimedPaths ?? [], plannedPaths: active ? [] : plan!.scopePaths,
      adoptedPaths: [], repoRoot: input.cwd,
    };
  }

  async editPlanClaims(input: GitArcClaimChanges & { cwd: string; threadId: string; intentName?: string; start?: boolean }) {
    this.claimEditCalls.push(input);
    const current = await this.readScope(input);
    const normalize = (values: string[] | undefined) => (values ?? []).map((value) => path.relative(input.cwd, value).replace(/\\/gu, "/"));
    const final = applyGitClaimChanges([...current?.plannedPaths ?? [], ...current?.claimedPaths ?? []], {
      ...input, addPaths: normalize(input.addPaths), removePaths: normalize(input.removePaths), adoptPaths: normalize(input.adoptPaths),
    });
    const result = await this.createPlan({
      ...input, intentDescription: "", intentName: input.intentName ?? current?.intentName ?? "",
      paths: final.map((value) => path.join(input.cwd, value)),
    });
    return input.start ? await this.startArc(input) : result;
  }

  async editArcClaims(input: GitArcClaimChanges & { cwd: string }) {
    this.arcClaimEditCalls.push(input.cwd);
    const state = this.states.get(input.cwd);
    if (!state || state.pendingPlan) throw new GitArcRejectionError({ reason: "inactiveArcRequiresStart" }, "Activate the inactive plan before editing active claims.");
    const claimedPaths = applyGitClaimChanges(state.claimedPaths, {
      inherit: true, addPaths: (input.addPaths ?? []).map((value) => path.relative(input.cwd, value).replace(/\\/gu, "/")),
    });
    this.states.set(input.cwd, { ...state, claimedPaths });
    return { checkpointCommit: state.checkpointCommit, checkpointRef: `refs/${state.checkpointCommit}`, kind: "arc", phase: "active", repoRoot: input.cwd, scopePaths: claimedPaths };
  }

  async createPlan(input: { cwd: string; intentDescription: string; intentName: string; paths: string[]; threadId: string }) {
    const relativePaths = input.paths.map((filePath) => path.relative(input.cwd, filePath).replace(/\\/gu, "/")).sort();
    const skippedIgnoredPaths = relativePaths.filter((filePath) => filePath.startsWith("ignored/"));
    const scopePaths = relativePaths.filter((filePath) => !filePath.startsWith("ignored/"));
    if (!scopePaths.length && skippedIgnoredPaths.length) {
      return { kind: "noop", noOp: true, repoRoot: input.cwd, scopePaths, skippedIgnoredPaths };
    }
    const checkpointCommit = input.cwd.toLowerCase().includes("fixture-copy")
      ? `${String(this.plans.size + 1).repeat(40).slice(0, 40)}`
      : "a".repeat(40);
    this.plans.set(input.cwd, {
      checkpointCommit, intentDescription: input.intentDescription, intentName: input.intentName,
      scopePaths, threadId: input.threadId, updatedAt: "2026-08-24T00:00:00.000Z",
    });
    return {
      checkpointCommit, checkpointRef: `refs/${checkpointCommit}`, intentName: input.intentName, kind: "plan",
      repoRoot: input.cwd, scopePaths, skippedIgnoredPaths,
    };
  }

  async startArc(input: { cwd: string }) {
    this.startCalls.push(input.cwd);
    const plan = this.plans.get(input.cwd)!;
    if (!plan.scopePaths.length) throw new GitArcRejectionError({ reason: "emptyPlan" }, "An empty Git arc plan cannot start.");
    this.states.set(input.cwd, {
      checkpointCommit: plan.checkpointCommit,
      claimedPaths: plan.scopePaths,
      intentDescription: plan.intentDescription,
      intentName: plan.intentName,
      phase: "active",
      proposals: [],
      threadId: plan.threadId,
      updatedAt: "2026-08-24T00:00:00.000Z",
    });
    return { checkpointCommit: plan.checkpointCommit, checkpointRef: `refs/${plan.checkpointCommit}`, changes: [], intentName: plan.intentName, repoRoot: input.cwd, scopePaths: plan.scopePaths };
  }

  async createInspectionSnapshot(cwd: string) {
    this.snapshotCalls.push(cwd);
    return { cwd };
  }

  async compare(input: { cwd: string; ref?: string }, snapshot?: object) {
    this.compareCalls.push(input);
    if (snapshot) this.compareSnapshots.push(snapshot);
    const state = this.states.get(input.cwd)!;
    const proposal = input.ref ? this.proposals.get(input.ref) : null;
    const scopePaths = proposal?.paths ?? state.claimedPaths;
    return {
      changes: scopePaths.map((filePath) => ({
        additions: 1,
        deletions: 0,
        diff: this.diffContents.get(`${input.cwd}:${filePath}`) ?? `diff --git a/${filePath} b/${filePath}\n`,
        kind: { move_path: null, type: "update" },
        path: filePath,
      })),
      checkpointCommit: state.checkpointCommit, checkpointRef: `refs/${state.checkpointCommit}`,
      hasUncommittedChanges: this.dirtyRoots.has(input.cwd), intentName: state.intentName,
      ...(proposal ? { proposalId: proposal.proposalId } : {}),
      repoRoot: input.cwd, scopePaths,
    };
  }

  async listUnclaimedWorkspaceDirt(input: { cwd: string }, snapshot?: object) {
    if (snapshot) this.dirtSnapshots.push(snapshot);
    return this.unclaimedDirt.get(input.cwd) ?? [];
  }

  async findLifecycleState(input: { cwd: string; threadId: string }) {
    this.lifecycleFindCalls.push(input.cwd);
    const state = this.states.get(input.cwd);
    return state?.threadId === input.threadId ? state : null;
  }

  async hasLiveClaimsAtRepoRoot(input: { cwd: string; threadId: string }) {
    this.claimPresenceCalls.push(input.cwd);
    const state = this.states.get(input.cwd);
    return Boolean(
      state
      && state.threadId === input.threadId
      && state.claimedPaths.length,
    );
  }

  async assertArcReleasable(input: { cwd: string }) {
    if (!this.states.has(input.cwd)) throw new Error("This thread does not own any live Git arc claims.");
  }

  async hasSavedArcStashAtRepoRoot(input: { cwd: string; threadId: string }) {
    const state = this.states.get(input.cwd);
    return Boolean(state && state.threadId === input.threadId && state.phase === "stashed");
  }

  async prepareDirtStashEviction() { return null; }

  async assertArcStashable(input: { cwd: string }) {
    if (this.states.get(input.cwd)?.phase !== "active") throw new Error("This thread does not own an active Git arc.");
  }

  async assertArcUnstashable(input: { cwd: string }) {
    if (this.states.get(input.cwd)?.phase !== "stashed") throw new Error("This thread does not own a stashed Git arc.");
  }

  async assertArcDiscardable(input: { cwd: string }) {
    if (this.states.get(input.cwd)?.phase !== "stashed") throw new Error("This thread does not own a stashed Git arc.");
  }

  async prepareStashOperation(input: { cwd: string }, action: "stash" | "unstash" | "discard") {
    if (action === "stash") await this.assertArcStashable(input);
    else if (action === "unstash") await this.assertArcUnstashable(input);
    else await this.assertArcDiscardable(input);
    let discarded: Awaited<ReturnType<FakeLocalGitArcController["discardStashedArc"]>> | null = null;
    return {
      result: {},
      apply: async () => {
        if (action === "stash") return await this.stashArc(input);
        if (action === "unstash") return await this.unstashArc(input);
        discarded = await this.discardStashedArc(input);
        return {};
      },
      rollback: async () => {
        if (action === "stash") await this.unstashArc(input);
        else if (action === "unstash") await this.restashArc(input);
        else {
          if (!discarded) throw new Error("Discarded work was not captured for rollback.");
          await this.undoDiscardedStash(input, discarded);
        }
      },
    };
  }

  async prepareAdoption(input: {
    cwd: string; threadId: string; source: { threadId: string }; transferStash?: boolean;
  }) {
    this.preparedAdoptions.push({ cwd: input.cwd, transferStash: input.transferStash });
    const source = this.states.get(input.cwd);
    if (!source || source.threadId !== input.source.threadId) throw new Error("Source claims are unavailable.");
    const result = {
      checkpointCommit: source.checkpointCommit, checkpointRef: `refs/${source.checkpointCommit}`,
      intentName: source.intentName, kind: "arc" as const, phase: source.phase,
      repoRoot: input.cwd, scopePaths: source.claimedPaths, claimedPaths: source.claimedPaths,
      additionalClaims: source.claimedPaths,
      stashedPaths: input.transferStash ? source.stashedPaths ?? [] : [],
    };
    return {
      result,
      apply: async () => {
        this.adoptionCalls.push(input.cwd);
        if (this.adoptionFailureRoots.has(input.cwd)) throw new Error("adoption failed");
        this.states.set(input.cwd, { ...source, threadId: input.threadId });
        return result;
      },
      rollback: async () => {
        this.undoAdoptionCalls.push(input.cwd);
        this.states.set(input.cwd, source);
      },
    };
  }

  async resolvePlanTransfer(input: { addPaths: string[]; cwd: string; removePaths: string[] }) {
    this.planTransferInputs.push(input);
    return this.planTransfers.get(input.cwd) ?? null;
  }

  async prepareReleaseToChild(input: {
    cwd: string; threadId: string; source: { threadId: string }; selectedPaths: string[]; transferStash?: boolean;
    planEdit?: { addPaths: string[]; removePaths: string[] };
  }) {
    this.preparedTransfers.push({ cwd: input.cwd, transferStash: input.transferStash });
    if (input.planEdit) this.preparedPlanEdits.push(input.planEdit);
    const source = this.states.get(input.cwd);
    if (!source || source.threadId !== input.source.threadId) throw new Error("Source claims are unavailable.");
    const paths = input.selectedPaths.map(value => path.relative(input.cwd, value).replace(/\\/gu, "/"));
    if (paths.some(value => !source.claimedPaths.includes(value))) throw new Error("Selected claims are unavailable.");
    const remaining = source.claimedPaths.filter(value => !paths.includes(value));
    const result = {
      checkpointCommit: source.checkpointCommit, checkpointRef: `refs/${source.checkpointCommit}`,
      intentName: source.intentName, kind: "arc" as const,
      phase: input.transferStash ? "stashed" as const : remaining.length ? "active" as const : "resolved" as const,
      repoRoot: input.cwd, scopePaths: remaining, releasedClaims: paths,
      stashedPaths: input.transferStash ? source.stashedPaths ?? [] : [],
    };
    return {
      result,
      apply: async () => {
        this.transferCalls.push({ cwd: input.cwd, paths });
        if (this.transferFailureRoots.has(input.cwd)) throw new Error("transfer failed");
        this.states.set(input.cwd, { ...source, threadId: input.threadId, claimedPaths: paths });
        return result;
      },
      rollback: async () => {
        this.undoTransferCalls.push(input.cwd);
        this.states.set(input.cwd, source);
      },
    };
  }

  async discardStashedArc(input: { cwd: string }) {
    this.discardCalls.push(input.cwd);
    if (this.discardFailureRoots.has(input.cwd)) throw new Error("discard failed");
    const previous = this.states.get(input.cwd);
    if (!previous || previous.phase !== "stashed") throw new Error("This thread does not own a stashed Git arc.");
    this.states.delete(input.cwd);
    return { previous };
  }

  async undoDiscardedStash(input: { cwd: string }, discarded: Awaited<ReturnType<FakeLocalGitArcController["discardStashedArc"]>>) {
    this.undoDiscardCalls.push(input.cwd);
    this.states.set(input.cwd, discarded.previous);
  }

  async stashArc(input: { cwd: string }) {
    this.stashCalls.push(input.cwd);
    if (this.stashFailureRoots.has(input.cwd)) throw new Error("stash failed");
    const state = this.states.get(input.cwd)!;
    const stashedPaths = [...state.claimedPaths];
    this.states.set(input.cwd, { ...state, claimedPaths: [], phase: "stashed", stashedPaths });
    return {
      checkpointCommit: state.checkpointCommit, checkpointRef: `refs/${state.checkpointCommit}`,
      conflictedPaths: [], intentName: state.intentName, kind: "arc", phase: "stashed" as const,
      repoRoot: input.cwd, scopePaths: [], stashedPaths,
    };
  }

  addLiveClaimsOverSavedStash(cwd: string, claimedPaths: string[]) {
    const state = this.states.get(cwd);
    if (!state?.stashedPaths?.length) throw new Error("Saved work is required before adding successor claims.");
    this.states.set(cwd, { ...state, claimedPaths, phase: "active" });
  }

  async unstashArc(input: { cwd: string }) {
    this.unstashCalls.push(input.cwd);
    if (this.unstashFailureRoots.has(input.cwd)) throw new Error("unstash failed");
    const state = this.states.get(input.cwd)!;
    const claimedPaths = [...(state.stashedPaths ?? [])];
    this.states.set(input.cwd, { ...state, claimedPaths, phase: "active", stashedPaths: undefined });
    return {
      checkpointCommit: state.checkpointCommit, checkpointRef: `refs/${state.checkpointCommit}`,
      conflictedPaths: [], intentName: state.intentName, kind: state.pendingPlan ? "plan" as const : "arc" as const, phase: "active" as const,
      repoRoot: input.cwd, scopePaths: claimedPaths, stashedPaths: [],
    };
  }

  async restashArc(input: { cwd: string }) {
    this.restashCalls.push(input.cwd);
    const state = this.states.get(input.cwd)!;
    const stashedPaths = [...state.claimedPaths];
    this.states.set(input.cwd, { ...state, claimedPaths: [], phase: "stashed", stashedPaths });
    return {
      checkpointCommit: state.checkpointCommit, checkpointRef: `refs/${state.checkpointCommit}`,
      conflictedPaths: [], intentName: state.intentName, kind: "arc", phase: "stashed" as const,
      repoRoot: input.cwd, scopePaths: [], stashedPaths,
    };
  }

  async releaseArc(input: { cwd: string; disown: boolean; paths?: string[] }) {
    const state = this.states.get(input.cwd);
    if (!state) throw new Error("This thread does not own any live Git arc claims.");
    const selected = input.paths?.map(value => path.relative(input.cwd, value).replaceAll("\\", "/"));
    const retainedClaims = selected?.length ? state.claimedPaths.filter(claim => !selected.includes(claim))
      : input.disown || !this.dirtyRoots.has(input.cwd) ? [] : state.claimedPaths;
    const releasedClaims = state.claimedPaths.filter(path => !retainedClaims.includes(path));
    if (retainedClaims.length) this.states.set(input.cwd, { ...state, claimedPaths: retainedClaims });
    else this.states.delete(input.cwd);
    return {
      checkpointCommit: state.checkpointCommit,
      checkpointRef: `refs/${state.checkpointCommit}`,
      intentName: state.intentName,
      kind: "arc",
      phase: retainedClaims.length ? "active" : "resolved",
      releasedClaims,
      repoRoot: input.cwd,
      scopePaths: retainedClaims,
      ...(releasedClaims.length ? {} : { unchanged: true }),
    };
  }

  async listLifecycleStates(input: { cwd: string }) {
    this.lifecycleListCalls.push(input.cwd);
    return this.states.has(input.cwd) ? [this.states.get(input.cwd)!] : [];
  }
  async findPlanState(input: { cwd: string }) { return this.plans.get(input.cwd) ?? null; }
  async listPlanStates(input: { cwd: string }) { return this.plans.has(input.cwd) ? [this.plans.get(input.cwd)!] : []; }
  async findPlanClaimCollisions(input: { checkpointCommit?: string; cwd: string }) {
    this.collisionCalls.push({ checkpointCommit: input.checkpointCommit, cwd: input.cwd });
    const plan = this.plans.get(input.cwd)!;
    return {
      checkpointCommit: input.checkpointCommit ?? plan.checkpointCommit,
      collisions: this.blockedRoots.has(input.cwd) ? [{
        entry: {
          checkpointCommit: "f".repeat(40), claimedPaths: plan.scopePaths,
          intentDescription: "", intentName: "Blocking arc", threadId: "blocking-thread",
          updatedAt: "2026-08-24T00:00:00.000Z",
        },
        overlaps: [{ claimedPath: plan.scopePaths[0], requestedPath: plan.scopePaths[0] }],
      }] : [],
      repoRoot: input.cwd,
      scopePaths: plan.scopePaths,
    };
  }

  async createProposal(input: { amendProposalId?: string; cwd: string; paths?: string[] }) {
    const state = this.states.get(input.cwd);
    const proposalId = `proposal-${++this.nextProposal}`;
    const amendmentPaths = input.amendProposalId ? this.proposals.get(input.amendProposalId)?.paths : undefined;
    const paths = (input.paths ?? amendmentPaths ?? state?.claimedPaths ?? []).map((filePath) => path.isAbsolute(filePath)
      ? path.relative(input.cwd, filePath).replace(/\\/gu, "/")
      : filePath);
    this.proposals.set(proposalId, { cwd: input.cwd, paths, proposalId });
    state?.proposals.push({
      paths, proposalId, status: "proposed",
      summary: { committedSha: null, description: "", mode: "commit", title: proposalId, totals: null },
    });
    return {
      baseCommit: "f".repeat(40), description: "", includeNewer: false, paths, proposalId,
      receivedPaths: input.paths, status: "proposed", title: proposalId,
    };
  }

  async getProposal(input: { cwd: string; proposalId: string }) {
    this.proposalDetailCalls.push(input.proposalId);
    return this.getStoredProposal(input);
  }

  private getStoredProposal(input: { cwd: string; proposalId: string }) {
    const proposal = this.proposals.get(input.proposalId);
    if (!proposal || proposal.cwd !== input.cwd) throw new GitArcRejectionError({ reason: "proposalNotFound", proposalId: input.proposalId });
    return proposal;
  }
}

/** Claim-coverage expectations here are about admission; `claimedPaths` has its own assertion. */
function withoutClaimedPaths<Result extends { claimedPaths?: unknown }>({ claimedPaths: _claimed, ...result }: Result) {
  return result;
}

function createNestedWorktreeProject(main: string): AgentEndpointProjectResolution {
  const lab = `${main}/.worktrees/lab`;
  const mainRoot = { id: "main", name: "main", root: main, rootPath: main };
  const labRoot: NestedGitRoot = {
    id: "lab", name: "lab", relativePath: ".worktrees/lab", root: lab, rootPath: lab,
    nested: { kind: "worktree", containingRootId: "main", projectId: "lab-project", rootId: "lab-checkout" },
  };
  return {
    cwd: main,
    project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("main-project"), kind: "git", root: main, rootPath: main, roots: [mainRoot, labRoot] },
    root: mainRoot,
  };
}

function createWorkspace(primary: string, secondary: string): AgentEndpointProjectResolution {
  const roots = [
    { id: "api", name: "API", root: primary, rootPath: primary },
    { id: "web", name: "Web", root: secondary, rootPath: secondary },
  ];
  return {
    cwd: primary,
    project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("workspace"), kind: "workspace", root: primary, rootPath: primary, roots },
    root: roots[0],
  };
}

test("workspace claim waits resolve current and explicit refs for every inactive plan member", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "Wait plan",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["src/api.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["src/web.ts"], rootId: "web" },
    ],
    ...identity,
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  const current = await controller.findPlanClaimCollisions(project, {
    action: "arcWait", refs: [], ...identity,
  });
  assert.deepEqual(current.members.map(({ rootId, scopePaths }) => ({ rootId, scopePaths })), [
    { rootId: "api", scopePaths: ["api:src/api.ts"] },
    { rootId: "web", scopePaths: ["web:src/web.ts"] },
  ]);
  local.collisionCalls.length = 0;
  await controller.findPlanClaimCollisions(project, {
    action: "arcWait",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
    ...identity,
  });
  assert.deepEqual(local.collisionCalls.map(({ checkpointCommit, cwd }) => ({
    checkpointCommit,
    cwd,
  })), [
    { checkpointCommit: plan.members[0].checkpointCommit, cwd: "C:/repo/api" },
    { checkpointCommit: plan.members[1].checkpointCommit, cwd: "C:/repo/web" },
  ]);
});

test("workspace wait start changes zero members when any planned repository is claimed", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "Wait plan",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["src/api.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["src/web.ts"], rootId: "web" },
    ],
    ...identity,
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  const request = {
    action: "arcWait" as const,
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
    ...identity,
  };
  let starts = 0;
  local.blockedRoots.add("C:/repo/api");
  local.blockedRoots.add("C:/repo/web");
  const blocked = await controller.tryStartWaitingArc(project, request, {
    beforeStart: () => { starts += 1; },
    throwIfAborted: () => undefined,
  });
  assert.ok(blocked.kind === "blocked");
  assert.deepEqual(blocked.collisions.flatMap(collision => collision.overlaps.map(overlap => overlap.requestedPath)), [
    "api:src/api.ts", "web:src/web.ts",
  ]);
  assert.equal(starts, 0);
  assert.deepEqual(local.startCalls, []);

  local.blockedRoots.clear();
  const started = await controller.tryStartWaitingArc(project, request, {
    beforeStart: () => { starts += 1; },
    throwIfAborted: () => undefined,
  });
  assert.equal(started.kind, "started");
  assert.equal(starts, 1);
  assert.deepEqual(new Set(local.startCalls), new Set(["C:/repo/api", "C:/repo/web"]));
});

test("active claims and Git ignore rules cover patch paths across workspace roots", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-claim-coverage-");
  const temporaryRoot = temporary.path;
  context.after(async () => await temporary.dispose());
  const apiRoot = path.join(temporaryRoot, "api");
  const webRoot = path.join(temporaryRoot, "web");
  const apiSource = path.join(apiRoot, "src");
  await mkdir(apiSource, { recursive: true });
  await mkdir(webRoot, { recursive: true });
  await Promise.all([
    execFileAsync("git", ["init"], { cwd: apiRoot }),
    execFileAsync("git", ["init"], { cwd: webRoot }),
  ]);
  await writeFile(path.join(apiSource, "nested.ts"), "export {};\n", "utf8");
  await writeFile(path.join(webRoot, "claimed.ts"), "export {};\n", "utf8");
  const trackedIgnored = path.join(apiRoot, "tracked.log");
  await writeFile(trackedIgnored, "tracked\n", "utf8");
  await execFileAsync("git", ["add", "tracked.log"], { cwd: apiRoot });
  const pair = path.join(apiRoot, "pair");
  await mkdir(path.join(pair, "ignored"), { recursive: true });
  await writeFile(path.join(pair, "gone.ts"), "export {};\n", "utf8");
  await execFileAsync("git", ["add", "pair/gone.ts"], { cwd: apiRoot });
  await rm(path.join(pair, "gone.ts"));
  await writeFile(path.join(pair, "one.ts"), "export {};\n", "utf8");
  await writeFile(path.join(pair, "ignored", "out.ts"), "export {};\n", "utf8");
  const leftover = path.join(apiRoot, "leftover");
  await mkdir(path.join(leftover, "ignored"), { recursive: true });
  await writeFile(path.join(leftover, "ignored", "out.ts"), "export {};\n", "utf8");
  await writeFile(path.join(leftover, "run.log"), "log\n", "utf8");
  const mixed = path.join(apiRoot, "mixed");
  await mkdir(path.join(mixed, "ignored"), { recursive: true });
  await writeFile(path.join(mixed, "ignored", "out.ts"), "export {};\n", "utf8");
  await writeFile(path.join(mixed, "visible.ts"), "export {};\n", "utf8");
  await writeFile(path.join(apiRoot, ".gitignore"), "ignored/\n*.log\n", "utf8");
  const project = createWorkspace(apiRoot, webRoot);
  const local = new FakeLocalGitArcController();
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: apiRoot, threadId: "claim-thread" };
  const checkWithClaims = async (paths: string[], threadId: string = identity.threadId) => (
    await controller.checkActiveClaimPaths(project, threadId, paths)
  );
  const check = async (paths: string[], threadId?: string) => withoutClaimedPaths(await checkWithClaims(paths, threadId));
  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "Protect patch paths.",
    intentName: "claim coverage",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["src", "future.ts", "pending", "pair/one.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["claimed.ts"], rootId: "web" },
    ],
    ...identity,
  }) as unknown as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    action: "arcStart",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
    ...identity,
  });

  const covered = [
    path.join(apiSource, "nested.ts"),
    path.join(apiSource, "new.ts"),
    path.join(apiRoot, "future.ts"),
    // A claimed path that does not exist yet still covers files created beneath it.
    path.join(apiRoot, "pending", "new.rs"),
    path.join(apiRoot, "pending", "deep", "x.rs"),
    path.join(webRoot, "claimed.ts"),
  ];
  const admitted = { allowed: true, pendingProposals: [], uncoveredPaths: [] };
  assert.deepEqual(await check(covered), admitted);
  if (process.platform === "win32") {
    assert.deepEqual(await check(covered.map((filePath) => filePath.toLowerCase())), admitted);
  }
  const uncovered = [path.join(apiRoot, "sibling.ts"), path.join(apiRoot, "pending.rs"), path.join(webRoot, "destination.ts"), path.join(temporaryRoot, "outside.ts")];
  assert.deepEqual(await check(uncovered), { allowed: false, pendingProposals: [], uncoveredPaths: uncovered });
  const ignored = [path.join(apiRoot, "ignored", "generated.ts"), path.join(apiRoot, "untracked.log")];
  assert.deepEqual(await check([...covered, ...ignored]), admitted);
  assert.deepEqual((await checkWithClaims([...covered, ...ignored])).claimedPaths, covered, "mode denials tell claimed files from gitignored ones");
  assert.deepEqual(await check([...ignored, trackedIgnored]), { allowed: false, pendingProposals: [], uncoveredPaths: [trackedIgnored] });
  assert.deepEqual(await check(ignored, "no-active-arc"), admitted);
  assert.deepEqual(await check(covered, "no-active-arc"), { allowed: false, pendingProposals: [], uncoveredPaths: covered });

  // An unclaimed folder is covered by the present Git-visible files deleting it would destroy.
  assert.deepEqual(await check([leftover]), admitted, "ignored-only folders need no claim");
  assert.deepEqual(await check([leftover], "no-active-arc"), admitted);
  assert.deepEqual(await check([pair]), admitted, "claimed files cover their folder; deleted tracked files are not destroyed");
  assert.deepEqual(await check([mixed]), { allowed: false, pendingProposals: [], uncoveredPaths: [path.join(mixed, "visible.ts")] });
  const nestedRoot = path.join(apiRoot, "ignored", "nest");
  await mkdir(nestedRoot, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: nestedRoot });
  const nestedHolder = path.join(apiRoot, "ignored");
  assert.deepEqual(
    withoutClaimedPaths(await controller.checkActiveClaimPaths(createWorkspace(apiRoot, nestedRoot), "no-active-arc", [nestedHolder])),
    { allowed: false, pendingProposals: [], uncoveredPaths: [nestedHolder] },
    "ignore rules never waive deleting a folder holding another root",
  );

  // Agents build on their own pending proposals only through stack layers: unsealed proposal files stay frozen.
  const proposal = await local.createProposal({ cwd: apiRoot, paths: ["src/nested.ts"] });
  const frozen = (paths: string[]) => [{ paths, proposalId: proposal.proposalId }];
  assert.deepEqual(await check(covered), { allowed: false, pendingProposals: frozen([covered[0]]), uncoveredPaths: [] });
  assert.deepEqual(await check([covered[0], uncovered[0]]), { allowed: false, pendingProposals: frozen([covered[0]]), uncoveredPaths: [uncovered[0]] });
  assert.deepEqual(await check([apiSource]), { allowed: false, pendingProposals: frozen([apiSource]), uncoveredPaths: [] },
    "a claimed folder holding proposal files is frozen too");
  local.sealProposals(apiRoot, [proposal.proposalId]);
  assert.deepEqual(await check(covered), admitted);

  const native = new OpenCodeToolsController({
    resolveCaller: async () => ({
      harness: "opencode",
      cwd: apiRoot,
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId),
    }),
    prepareExecution: async () => { throw new Error("must not execute"); },
  });
  const admit = async (resources: string[]) => JSON.parse(await native.patchClaims({
    callerThreadId: null, raw: JSON.stringify({ sessionID: "native", resources }),
  }, caller => controller.checkActiveClaimPaths(project, caller.threadId, caller.paths), new AbortController().signal));
  assert.deepEqual(await admit([
    "src/nested.ts", "src/new.ts", "future.ts", "../web/claimed.ts", covered[0],
  ]), { allowed: true });
  for (const resource of ["sibling.ts", "pending.rs", "../web/destination.ts", "../outside.ts", uncovered[3]]) {
    assert.equal((await admit(["src/nested.ts", resource])).allowed, false);
  }
  assert.deepEqual(await admit(["ignored/generated.ts", "untracked.log"]), { allowed: true });
  assert.equal((await admit(["tracked.log"])).allowed, false);
});

test("workspace arc results qualify ignored skips and become no-ops only when every member skips", async () => {
  const apiRoot = "C:/workspace/api";
  const webRoot = "C:/workspace/web";
  const project = createWorkspace(apiRoot, webRoot);
  const controller = new WorkbenchWorkspaceGitArcController(
    new FakeLocalGitArcController() as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: apiRoot, threadId: "ignored-plan-thread" };

  const mixed = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "mixed ignored plan",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["ignored/generated.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["src/valid.ts"], rootId: "web" },
    ],
    ...identity,
  }) as Record<string, unknown>;
  assert.equal(mixed.noOp, false);
  assert.deepEqual(mixed.scopePaths, ["web:src/valid.ts"]);
  assert.deepEqual(mixed.skippedIgnoredPaths, ["api:ignored/generated.ts"]);
  assert.equal(typeof mixed.checkpointCommit, "string");

  const skipped = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "ignored-only plan",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["ignored/api.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["ignored/web.ts"], rootId: "web" },
    ],
    ...identity,
  }) as Record<string, unknown>;
  assert.equal(skipped.noOp, true);
  assert.deepEqual(skipped.scopePaths, []);
  assert.deepEqual(skipped.skippedIgnoredPaths, ["api:ignored/api.ts", "web:ignored/web.ts"]);
  assert.equal(skipped.checkpointCommit, undefined);
});

test("one workspace arc aggregates two repositories and keeps proposals root-specific", async () => {
  const apiRoot = "C:/workspace/api";
  const webRoot = "C:/workspace/web";
  const project = createWorkspace(apiRoot, webRoot);
  const local = new FakeLocalGitArcController();
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: apiRoot, threadId: "workspace-thread" };

  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "Change both projects.",
    intentName: "multi-project change",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["one.txt"], rootId: "api" },
      { adoptPaths: [], paths: ["two.txt"], rootId: "web" },
    ],
    ...identity,
  }) as unknown as { members: Array<{ checkpointCommit: string; rootId: string }>; scopePaths: string[] };

  assert.deepEqual(plan.scopePaths, ["api:one.txt", "web:two.txt"]);
  assert.deepEqual(plan.members.map(({ rootId }) => rootId), ["api", "web"]);
  const plannedState = await controller.findPlanState(project, identity.threadId);
  assert.ok(plannedState);
  const { threadId: _planThreadId, ...sidebarPlan } = plannedState;
  assert.doesNotThrow(() => WorkbenchGitArcPlanStateSchema.parse(sidebarPlan));
  const refs = plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId }));
  await controller.execute(project, { action: "arcStart", refs, ...identity });
  const lifecycleReadsBeforeClaims = local.lifecycleFindCalls.length + local.lifecycleListCalls.length;
  assert.equal(await controller.hasLiveClaims(project, identity.threadId), true);
  assert.deepEqual(local.claimPresenceCalls, [apiRoot, webRoot]);
  assert.equal(local.lifecycleFindCalls.length + local.lifecycleListCalls.length, lifecycleReadsBeforeClaims);

  const comparison = await controller.execute(project, {
    action: "compare", refs: [], roots: [], ...identity,
  }, { modifiedSince: 1 }) as { changes: Array<{ path: string }>; hasUncommittedChanges: boolean };
  assert.deepEqual(comparison.changes.map(({ path: filePath }) => filePath), ["api:one.txt", "web:two.txt"]);
  assert.equal(comparison.hasUncommittedChanges, false);
  local.dirtyRoots.add(webRoot);
  const dirtyComparison = await controller.execute(project, {
    action: "compare", refs: [], roots: [], ...identity,
  }, { modifiedSince: 1 }) as { hasUncommittedChanges: boolean };
  assert.equal(dirtyComparison.hasUncommittedChanges, true);
  local.dirtyRoots.delete(webRoot);

  await assert.rejects(controller.execute(project, {
    action: "proposalCreate", amend: false, description: "", title: "ambiguous proposal", ...identity,
  }), /requires rootId/u);
  const apiProposal = await controller.execute(project, {
    action: "proposalCreate", amend: false, description: "", rootId: "api", title: "change api", ...identity,
  }) as { proposalId: string; rootId: string };
  const webProposal = await controller.execute(project, {
    action: "proposalCreate", amend: false, description: "", rootId: "web", title: "change web", ...identity,
  }) as { proposalId: string; rootId: string };
  assert.equal(apiProposal.rootId, "api");
  assert.equal(webProposal.rootId, "web");
  const compareCallCount = local.compareCalls.length;
  await controller.execute(project, {
    action: "compare",
    refs: [
      { ref: apiProposal.proposalId, rootId: "api" },
      { ref: webProposal.proposalId, rootId: "web" },
    ],
    roots: [],
    ...identity,
  }, { modifiedSince: 1 });
  assert.deepEqual(local.compareCalls.slice(compareCallCount), [
    { cwd: apiRoot, patches: false, ref: apiProposal.proposalId, threadId: identity.threadId },
    { cwd: webRoot, patches: false, ref: webProposal.proposalId, threadId: identity.threadId },
  ]);
  const messageAmendment = await controller.execute(project, {
    action: "proposalCreate", amend: false, amendProposalId: webProposal.proposalId,
    description: "Replacement description", title: "Replacement title", ...identity,
  }) as { paths: string[]; proposalId: string; receivedPaths?: string[]; rootId: string };
  assert.deepEqual({
    paths: messageAmendment.paths,
    receivedPaths: messageAmendment.receivedPaths,
    rootId: messageAmendment.rootId,
  }, {
    paths: ["two.txt"],
    receivedPaths: undefined,
    rootId: "web",
  });
  const contentAmendment = await controller.execute(project, {
    action: "proposalCreate", amend: true, amendProposalId: webProposal.proposalId,
    description: "Content amendment", freshDescription: "Keep web history intact",
    freshTitle: "Add web content", title: "Amend web content", ...identity,
  }) as { paths: string[]; proposalId: string; receivedPaths?: string[]; rootId: string };
  assert.deepEqual({
    paths: contentAmendment.paths,
    receivedPaths: contentAmendment.receivedPaths,
    rootId: contentAmendment.rootId,
  }, {
    paths: ["two.txt"],
    receivedPaths: ["two.txt"],
    rootId: "web",
  });

  const findCallsBefore = local.lifecycleFindCalls.length;
  const listCallsBefore = local.lifecycleListCalls.length;
  const proposalDetailCallsBefore = local.proposalDetailCalls.length;
  const lifecycle = await controller.findLifecycleState(project, identity.threadId);
  assert.deepEqual(local.lifecycleFindCalls.slice(findCallsBefore).sort(), [apiRoot, webRoot].sort());
  assert.equal(local.lifecycleListCalls.length, listCallsBefore);
  // Roots come from the lifecycle's own summary paths: aggregation reads no proposal.
  assert.equal(local.proposalDetailCalls.length, proposalDetailCallsBefore);
  assert.ok(lifecycle);
  assert.ok(lifecycle.proposals.every(({ summary }) => summary), "aggregate proposals publish their summaries");
  assert.ok(lifecycle.members.every(({ proposals }) => proposals.every(proposal => !("summary" in proposal) && !("paths" in proposal))),
    "member proposals publish neither repository paths nor a second copy of each summary");
  const { threadId: _arcThreadId, ...sidebarLifecycle } = lifecycle;
  assert.deepEqual(WorkbenchGitArcLifecycleStateSchema.parse(sidebarLifecycle).claimedPaths, ["api:one.txt", "web:two.txt"]);
  assert.deepEqual(lifecycle?.claimedPaths, ["api:one.txt", "web:two.txt"]);
  assert.deepEqual(lifecycle?.proposals.map(({ proposalId, rootId }) => ({ proposalId, rootId })), [
    { proposalId: apiProposal.proposalId, rootId: "api" },
    { proposalId: webProposal.proposalId, rootId: "web" },
    { proposalId: messageAmendment.proposalId, rootId: "web" },
    { proposalId: contentAmendment.proposalId, rootId: "web" },
  ]);

  local.dirtyRoots.add(webRoot);
  const partial = await controller.execute(project, {
    action: "arcRelease", disown: false, ...identity,
  }) as { releasedClaims: string[]; scopePaths: string[] };
  assert.deepEqual(partial.releasedClaims, ["api:one.txt"]);
  assert.deepEqual(partial.scopePaths, ["web:two.txt"]);
  assert.deepEqual((await controller.findLifecycleState(project, identity.threadId))?.claimedPaths, ["web:two.txt"]);
  const released = await controller.execute(project, {
    action: "arcRelease", disown: true, ...identity,
  }) as { releasedClaims: string[] };
  assert.deepEqual(released.releasedClaims, ["web:two.txt"]);
  assert.equal(await controller.findLifecycleState(project, identity.threadId), null);
  assert.equal(await controller.hasLiveClaims(project, identity.threadId), false);
});

test("selected disown releases only the named root's dirty claims", async () => {
  const apiRoot = "C:/workspace/api";
  const webRoot = "C:/workspace/web";
  const project = createWorkspace(apiRoot, webRoot);
  const local = new FakeLocalGitArcController();
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: apiRoot, threadId: "workspace-thread" };
  const plan = await controller.execute(project, {
    action: "plan", adoptPaths: [], intentDescription: "Change both projects.", intentName: "multi-project change", paths: [],
    roots: [
      { adoptPaths: [], paths: ["one.txt"], rootId: "api" },
      { adoptPaths: [], paths: ["two.txt"], rootId: "web" },
    ],
    ...identity,
  }) as unknown as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    action: "arcStart", refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })), ...identity,
  });
  local.dirtyRoots.add(apiRoot);
  local.dirtyRoots.add(webRoot);
  const released = await controller.execute(project, {
    action: "arcRelease", disown: true, paths: ["web:two.txt"], ...identity,
  }) as { releasedClaims: string[] };
  assert.deepEqual(released.releasedClaims, ["web:two.txt"]);
  assert.deepEqual((await controller.findLifecycleState(project, identity.threadId))?.claimedPaths, ["api:one.txt"]);
});

test("workspace diff uses one packed page budget and reports dirt from every repository", async () => {
  const apiRoot = "C:/workspace/api";
  const webRoot = "C:/workspace/web";
  const project = createWorkspace(apiRoot, webRoot);
  const local = new FakeLocalGitArcController();
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
  );
  const identity = { cwd: apiRoot, threadId: "paged-thread" };
  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "Page workspace diff",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["a.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["b.ts", "c.ts"], rootId: "web" },
    ],
    ...identity,
  }) as unknown as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    action: "arcStart",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
    ...identity,
  });

  local.diffContents.set(`${apiRoot}:a.ts`, "a".repeat(8_000));
  local.diffContents.set(`${webRoot}:b.ts`, "b".repeat(8_000));
  local.diffContents.set(`${webRoot}:c.ts`, "c".repeat(6_000));
  local.unclaimedDirt.set(apiRoot, ["loose-api.ts"]);
  local.unclaimedDirt.set(webRoot, ["loose-web.ts"]);

  const first = await controller.execute(project, {
    action: "diff", refs: [], roots: [], ...identity,
  }, { modifiedSince: 100 }) as {
    changes: Array<{ path: string }>;
    diff: string;
    nextPage: number | null;
    unclaimedDirtPaths: string[];
  };
  const second = await controller.execute(project, {
    action: "diff", page: 2, refs: [], roots: [], ...identity,
  }, { modifiedSince: 100 }) as {
    changes: Array<{ path: string }>;
    diff: string;
    nextPage: number | null;
  };

  assert.deepEqual(first.changes.map(({ path: filePath }) => filePath), ["api:a.ts", "web:c.ts"]);
  assert.deepEqual(second.changes.map(({ path: filePath }) => filePath), ["web:b.ts"]);
  assert.equal(first.nextPage, 2);
  assert.equal(second.nextPage, null);
  assert.deepEqual(first.unclaimedDirtPaths, ["api:loose-api.ts", "web:loose-web.ts"]);
  assert.equal(local.snapshotCalls.length, 4);
  assert.equal(local.compareSnapshots.length, 4);
  assert.equal(local.dirtSnapshots.length, 4);
  assert(local.compareSnapshots.every((snapshot) => local.dirtSnapshots.includes(snapshot)));
});

test("workspace roots in one repository share one member while keeping qualified root paths", async () => {
  const repoRoot = "C:/workspace/repo";
  const project = createWorkspace(repoRoot, path.join(repoRoot, "nested"));
  project.project.roots.push({ id: "docs", name: "Docs", root: path.join(repoRoot, "docs"), rootPath: path.join(repoRoot, "docs") });
  const controller = new WorkbenchWorkspaceGitArcController(
    new FakeLocalGitArcController() as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async () => repoRoot,
  );
  const result = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    cwd: repoRoot,
    intentDescription: "",
    intentName: "shared repository roots",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["ordinary.txt"], rootId: "api" },
      { adoptPaths: [], paths: ["one.txt"], rootId: "web" },
    ],
    threadId: "shared-repository-thread",
  }) as unknown as { members: Array<{ checkpointCommit: string }>; scopePaths: string[] };

  assert.equal(result.members.length, 1);
  assert.deepEqual(result.scopePaths, ["api:ordinary.txt", "web:one.txt"]);
  await controller.execute(project, {
    action: "arcStart", cwd: repoRoot, refs: [{ ref: result.members[0].checkpointCommit, rootId: "api" }],
    threadId: "shared-repository-thread",
  });
  const webProposal = await controller.execute(project, {
    action: "proposalCreate", amend: false, cwd: repoRoot, description: "", rootId: "web",
    threadId: "shared-repository-thread", title: "change web",
  }) as { paths: string[] };
  assert.deepEqual(webProposal.paths, ["nested/one.txt"]);
  await assert.rejects(controller.execute(project, {
    action: "proposalCreate", amend: false, cwd: repoRoot, description: "", paths: ["web:one.txt"], rootId: "api",
    threadId: "shared-repository-thread", title: "cross-root proposal",
  }), /cannot include paths from another workspace root/u);
  await assert.rejects(controller.execute(project, {
    action: "proposalCreate", amend: false, cwd: repoRoot, description: "", rootId: "docs",
    threadId: "shared-repository-thread", title: "empty-root proposal",
  }), /has no claimed paths to propose/u);
});

test("workspace mutations expand directory claims to their contained files", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/workspace/api", "C:/workspace/web");
  const snapshots: WorkbenchGitClaimSnapshot[] = [];
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
    (snapshot) => snapshots.push(snapshot),
    async ({ scopePaths }) => scopePaths.flatMap((scope) => (
        scope === "src" ? ["src/one.ts", "src/two.ts"] : ["packages/ui/Button.tsx"]
      )),
  );
  const identity = { cwd: project.cwd, threadId: "claim-thread" };
  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "observe claims",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["src"], rootId: "api" },
      { adoptPaths: [], paths: ["packages/ui"], rootId: "web" },
    ],
    ...identity,
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    action: "arcStart",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
    ...identity,
  });
  assert.deepEqual(snapshots.slice(-2).map(({ roots }) => roots), [
    [{ paths: ["src/one.ts", "src/two.ts"], rootId: "api" }],
    [{ paths: ["packages/ui/Button.tsx"], rootId: "web" }],
  ]);
  await controller.execute(project, { action: "arcRelease", disown: true, ...identity });
  assert.deepEqual(snapshots.slice(-2).map(({ roots }) => roots), [
    [{ paths: [], rootId: "api" }],
    [{ paths: [], rootId: "web" }],
  ]);
});

test("workspace partial mutation failure still observes every member's post-failure claim truth", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/workspace/api", "C:/workspace/web");
  const snapshots: WorkbenchGitClaimSnapshot[] = [];
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
    (snapshot) => snapshots.push(snapshot),
    async ({ scopePaths }) => scopePaths,
  );
  const identity = { cwd: project.cwd, threadId: "partial-thread" };
  const plan = await controller.execute(project, {
    action: "plan",
    adoptPaths: [],
    intentDescription: "",
    intentName: "partial claims",
    paths: [],
    roots: [
      { adoptPaths: [], paths: ["src/api.ts"], rootId: "api" },
      { adoptPaths: [], paths: ["src/web.ts"], rootId: "web" },
    ],
    ...identity,
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  const start = local.startArc.bind(local);
  local.startArc = async (input: { cwd: string }) => {
    if (input.cwd === "C:/workspace/web") throw new GitArcRejectionError({ reason: "emptyPlan" }, "web start failed");
    return await start(input);
  };
  snapshots.length = 0;
  await assert.rejects(controller.execute(project, {
    action: "arcStart",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
    ...identity,
  }), (error: Error) => {
    assert.ok("workspace" in error);
    assert.deepEqual(error.workspace, { failedRootIds: ["web"], completedRootIds: ["api"], stage: "operation" });
    assert.ok(error.cause instanceof GitArcRejectionError);
    assert.deepEqual(error.cause.rejection, { reason: "emptyPlan" });
    return true;
  });
  assert.deepEqual(snapshots.map(({ roots }) => roots), [
    [{ paths: ["src/api.ts"], rootId: "api" }],
    [{ paths: [], rootId: "web" }],
  ]);
});

test("workspace stash and unstash compensate completed members when a later repository fails", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async root => root,
  );
  const identity = { cwd: project.cwd, threadId: "thread-stash" };
  const plan = await controller.execute(project, {
    ...identity,
    action: "planClaims",
    addPaths: [],
    adoptPaths: [],
    inherit: false,
    intentName: "stash together",
    removePaths: [],
    roots: [
      { rootId: "api", addPaths: ["one.ts"], adoptPaths: [], removePaths: [] },
      { rootId: "web", addPaths: ["two.ts"], adoptPaths: [], removePaths: [] },
    ],
    start: false,
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    ...identity,
    action: "arcStart",
    checkpointCommit: undefined,
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
  });

  local.stashFailureRoots.add("C:/repo/web");
  await assert.rejects(controller.execute(project, { ...identity, action: "arcStash" }), /stash failed/u);
  assert.deepEqual(local.stashCalls.map(path.normalize), [path.resolve("C:/repo/api"), path.resolve("C:/repo/web")].map(path.normalize));
  assert.deepEqual(local.unstashCalls.map(path.normalize), [path.resolve("C:/repo/api")].map(path.normalize));
  assert.equal((await controller.findLifecycleState(project, identity.threadId))?.phase, "active");

  local.stashFailureRoots.clear();
  local.markPendingPlan("C:/repo/api");
  await controller.execute(project, { ...identity, action: "arcStash" });
  local.unstashCalls.length = 0;
  local.unstashFailureRoots.add("C:/repo/web");
  await assert.rejects(controller.execute(project, { ...identity, action: "arcUnstash" }), /unstash failed/u);
  assert.deepEqual(local.restashCalls.map(path.normalize), [path.resolve("C:/repo/api")].map(path.normalize));
  assert.equal((await controller.findLifecycleState(project, identity.threadId))?.phase, "stashed");
  const scopePhase = async () => ScopeMembersSchema.parse(await controller.execute(project, { ...identity, action: "arcScope" })).members[0]?.phase;
  assert.equal(await scopePhase(), "stashed");
  assert.equal(await controller.hasLiveClaims(project, identity.threadId), false);
  assert.equal(await controller.settleThread(project, identity.threadId), true, "saved work never holds settlement");
  local.discardFailureRoots.add("C:/repo/web");
  await assert.rejects(controller.execute(project, { ...identity, action: "arcDiscardStash" }), /discard failed/u);
  assert.deepEqual(local.undoDiscardCalls.map(path.normalize), [path.resolve("C:/repo/api")]);
  assert.equal((await controller.findLifecycleState(project, identity.threadId))?.phase, "stashed");
  local.discardFailureRoots.clear();
  local.unstashFailureRoots.clear();
  const restored = await controller.execute(project, { ...identity, action: "arcUnstash" });
  assert.match(renderGitArcOutput({
    method: "POST", path: "/api/git/arc/unstash", responseKind: "git-arc-unstash",
  }, restored as Record<string, unknown>), /^arc unstash plan$/mu);
  assert.equal(await scopePhase(), "plan");
});

test("workspace whole adoption includes a root holding pending sealed proposals but no source claims", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async root => root,
  );
  const source = { cwd: project.cwd, threadId: "source" };
  const plan = await controller.execute(project, {
    ...source, action: "planClaims", inherit: false, start: false, intentName: "sealed work",
    addPaths: [], removePaths: [], adoptPaths: [],
    roots: [{ rootId: "web", addPaths: ["one.ts"], removePaths: [], adoptPaths: [] }],
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    ...source, action: "arcStart",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
  });
  const root = local.startCalls[0];
  const proposal = await controller.execute(project, {
    ...source, action: "proposalCreate", amend: false, description: "", rootId: "web", title: "sealed work",
  }) as { proposalId: string };
  local.sealProposals(root, [proposal.proposalId], []);

  await controller.adopt(project, { cwd: project.cwd, source, threadId: "recipient" });
  assert.deepEqual(local.adoptionCalls.map(path.normalize), [path.resolve(root)]);
});

test("workspace adoption restores an earlier source member when a later member fails", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async root => root,
  );
  const source = { cwd: project.cwd, threadId: "child" };
  const plan = await controller.execute(project, {
    ...source, action: "planClaims", inherit: false, start: false,
    intentName: "child work", addPaths: [], removePaths: [], adoptPaths: [],
    roots: [
      { rootId: "api", addPaths: ["one.ts"], removePaths: [], adoptPaths: [] },
      { rootId: "web", addPaths: ["two.ts"], removePaths: [], adoptPaths: [] },
    ],
  }) as { members: Array<{ checkpointCommit: string; rootId: string }> };
  await controller.execute(project, {
    ...source, action: "arcStart",
    refs: plan.members.map(({ checkpointCommit, rootId }) => ({ ref: checkpointCommit, rootId })),
  });
  local.adoptionFailureRoots.add("C:/repo/web");
  await assert.rejects(controller.adopt(project, {
    cwd: project.cwd, threadId: "parent",
    source: { threadId: "child" },
  }), /adoption failed/u);
  assert.deepEqual(local.adoptionCalls.map(path.normalize), [
    path.resolve("C:/repo/api"), path.resolve("C:/repo/web"),
  ].map(path.normalize));
  assert.deepEqual(local.undoAdoptionCalls.map(path.normalize), [path.resolve("C:/repo/api")].map(path.normalize));
  assert.deepEqual((await controller.findLifecycleState(project, "child"))?.claimedPaths, ["api:one.ts", "web:two.ts"]);
  assert.equal(await controller.findLifecycleState(project, "parent"), null);
});

test("selected release leaves other roots claimed and compensates a later transfer failure", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async root => root,
  );
  for (const [rootId, file] of [["api", "one.ts"], ["web", "two.ts"]] as const) {
    const cwd = `C:/repo/${rootId}`;
    await local.createPlan({ cwd, threadId: "parent", paths: [`${cwd}/${file}`], intentName: "parent work", intentDescription: "" });
    await local.startArc({ cwd });
  }
  const input = {
    cwd: project.cwd, threadId: "parent",
    destination: { threadId: "child" },
  };
  const result = await controller.releaseToChild(project, { ...input, paths: ["api:one.ts"] });
  assert.deepEqual(result.releasedClaims, ["api:one.ts"]);
  assert.deepEqual(result.scopePaths, ["web:two.ts"]);
  assert.deepEqual((await controller.findLifecycleState(project, "child"))?.claimedPaths, ["api:one.ts"]);
  assert.deepEqual((await controller.findLifecycleState(project, "parent"))?.claimedPaths, ["web:two.ts"]);

  await local.createPlan({
    cwd: "C:/repo/api", threadId: "parent",
    paths: ["C:/repo/api/one.ts"], intentName: "parent work", intentDescription: "",
  });
  await local.startArc({ cwd: "C:/repo/api" });
  local.transferFailureRoots.add("C:/repo/web");
  await assert.rejects(controller.releaseToChild(project, {
    ...input, paths: ["api:one.ts", "web:two.ts"],
  }), /transfer failed/u);
  assert.deepEqual(local.undoTransferCalls, ["C:/repo/api"]);
  assert.deepEqual((await controller.findLifecycleState(project, "parent"))?.claimedPaths, ["api:one.ts", "web:two.ts"]);
});

test("plan-selected release resolves each repository under its lock and only moves what the child's plan selects", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async root => root,
  );
  for (const [rootId, files] of [["api", ["one.ts", "keep.ts"]], ["web", ["two.ts"]]] as const) {
    const cwd = `C:/repo/${rootId}`;
    await local.createPlan({ cwd, threadId: "parent", paths: files.map(file => `${cwd}/${file}`), intentName: "parent work", intentDescription: "" });
    await local.startArc({ cwd });
  }
  const input = {
    cwd: project.cwd, threadId: "parent", paths: [],
    destination: { threadId: "child" },
  };
  const nothing = { addPaths: [], removePaths: [] };

  await assert.rejects(controller.releaseToChild(project, { ...input, fromPlan: nothing }), /inactive plan/iu);

  local.planTransfers.set("C:/repo/web", { selectedPaths: [], editsPlan: false });
  await assert.rejects(controller.releaseToChild(project, { ...input, fromPlan: nothing }), /covers none/iu);
  assert.deepEqual(local.transferCalls, []);

  local.planTransfers.set("C:/repo/api", { selectedPaths: ["one.ts"], editsPlan: true });
  const fromPlan = { addPaths: [], removePaths: ["api:keep.ts"] };
  const result = await controller.releaseToChild(project, { ...input, fromPlan });
  assert.deepEqual(result.releasedClaims, ["api:one.ts"]);
  assert.deepEqual(local.planTransferInputs.findLast(({ cwd }) => cwd === "C:/repo/api")?.removePaths.map(value => value.replace(/\\/gu, "/")), ["C:/repo/api/keep.ts"]);
  assert.deepEqual(local.transferCalls, [{ cwd: "C:/repo/api", paths: ["one.ts"] }]);
  assert.deepEqual(local.preparedPlanEdits.map(edit => edit?.removePaths.map(value => value.replace(/\\/gu, "/"))), [["C:/repo/api/keep.ts"]]);
  assert.deepEqual((await controller.findLifecycleState(project, "parent"))?.claimedPaths, ["web:two.ts"]);

  await local.createPlan({ cwd: "C:/repo/api", threadId: "parent", paths: ["C:/repo/api/one.ts"], intentName: "parent work", intentDescription: "" });
  await local.startArc({ cwd: "C:/repo/api" });
  local.planTransfers.set("C:/repo/web", { selectedPaths: ["two.ts"], editsPlan: false });
  local.transferFailureRoots.add("C:/repo/web");
  await assert.rejects(controller.releaseToChild(project, { ...input, fromPlan: nothing }), /transfer failed/u);
  assert.deepEqual(local.undoTransferCalls, ["C:/repo/api"], "a later repository's failure rolls earlier ones back");
});

test("workspace transfers preserve explicit leave-stash intent for each repository", async () => {
  for (const route of ["selected adoption", "full adoption", "release"] as const) {
    const local = new FakeLocalGitArcController();
    const project = createWorkspace("C:/repo/api", "C:/repo/web");
    const controller = new WorkbenchWorkspaceGitArcController(
      local as unknown as WorkbenchGitCheckpointController,
      new WorkbenchThreadTransitionCoordinator(),
      async root => root,
    );
    await local.createPlan({
      cwd: "C:/repo/web", threadId: "parent",
      paths: ["C:/repo/web/two.ts"], intentName: "saved parent work", intentDescription: "",
    });
    await local.startArc({ cwd: "C:/repo/web" });
    await controller.execute(project, {
      cwd: project.cwd, threadId: "parent", action: "arcStash",
    });
    local.addLiveClaimsOverSavedStash("C:/repo/web", ["three.ts"]);

    if (route === "release") {
      await controller.releaseToChild(project, {
        cwd: project.cwd,
        destination: { threadId: "child" },
        paths: ["web:three.ts"],
        threadId: "parent",
        transferStash: false,
      });
      assert.deepEqual(local.preparedTransfers.map(input => ({ ...input, cwd: path.normalize(input.cwd) })),
        [{ cwd: path.resolve("C:/repo/web"), transferStash: false }], route);
    } else {
      await controller.adopt(project, {
        cwd: project.cwd,
        source: { threadId: "parent" },
        threadId: "child",
        transferStash: false,
      }, undefined, route === "selected adoption" ? ["web:three.ts"] : undefined);
      assert.deepEqual(local.preparedAdoptions.map(input => ({ ...input, cwd: path.normalize(input.cwd) })),
        [{ cwd: path.resolve("C:/repo/web"), transferStash: false }], route);
    }
  }
});

test("workspace release transfers saved stash without requiring live claim paths", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async root => root,
  );
  await local.createPlan({
    cwd: "C:/repo/web", threadId: "parent",
    paths: ["C:/repo/web/two.ts"], intentName: "saved parent work", intentDescription: "",
  });
  await local.startArc({ cwd: "C:/repo/web" });
  await controller.execute(project, {
    cwd: project.cwd, threadId: "parent", action: "arcStash",
  });

  const result = await controller.releaseToChild(project, {
    cwd: project.cwd,
    destination: { threadId: "child" },
    paths: [],
    threadId: "parent",
    transferStash: true,
  });

  assert.deepEqual(result.releasedClaims, []);
  assert.deepEqual(result.stashedPaths, ["web:two.ts"]);
  assert.equal(await controller.findLifecycleState(project, "parent"), null);
  assert.deepEqual((await controller.findLifecycleState(project, "child"))?.stashedPaths, ["web:two.ts"]);
});

test("a caller stash in another root blocks the whole source stash transfer", async () => {
  const local = new FakeLocalGitArcController();
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async root => root,
  );
  for (const [threadId, rootId, file] of [
    ["parent", "api", "one.ts"], ["child", "web", "two.ts"],
  ] as const) {
    const identity = { cwd: project.cwd, threadId };
    const cwd = `C:/repo/${rootId}`;
    await local.createPlan({ cwd, threadId, paths: [`${cwd}/${file}`], intentName: "save work", intentDescription: "" });
    await local.startArc({ cwd });
    await controller.execute(project, { ...identity, action: "arcStash" });
  }
  assert.deepEqual((await controller.findLifecycleState(project, "parent"))?.stashedPaths, ["api:one.ts"]);
  assert.deepEqual((await controller.findLifecycleState(project, "child"))?.stashedPaths, ["web:two.ts"]);
  await assert.rejects(controller.adopt(project, {
    cwd: project.cwd, threadId: "parent",
    source: { threadId: "child" }, transferStash: true,
  }), /already has a stash/u);
  assert.deepEqual(local.adoptionCalls, []);
  assert.deepEqual((await controller.findLifecycleState(project, "parent"))?.stashedPaths, ["api:one.ts"]);
  assert.deepEqual((await controller.findLifecycleState(project, "child"))?.stashedPaths, ["web:two.ts"]);
  await local.createPlan({
    cwd: "C:/repo/web", threadId: "parent",
    paths: ["C:/repo/web/two.ts"], intentName: "continue work", intentDescription: "",
  });
  await local.startArc({ cwd: "C:/repo/web" });
  await assert.rejects(controller.execute(project, {
    cwd: project.cwd, threadId: "parent", action: "arcStash",
  }), /already has a stash/u);
  assert.deepEqual((await controller.findLifecycleState(project, "parent"))?.stashedPaths, ["api:one.ts"]);
});

test("workspace retention defers a whole thread before pruning any repository member", async () => {
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const pruned: string[] = [];
  const durableByRepository: Array<{ cwd: string; proposalIds: string[] }> = [];
  const controller = new WorkbenchWorkspaceGitArcController({
    canPruneThreadHistory: async ({ cwd, threadId }: { cwd: string; threadId: string }) => (
      threadId !== "deferred" || cwd.endsWith("api")
    ),
    pruneThreadHistory: async ({
      cwd, durableProposalIds, threadId,
    }: { cwd: string; durableProposalIds: string[]; threadId: string }) => {
      pruned.push(`${cwd}:${threadId}`);
      if (threadId === "eligible") durableByRepository.push({ cwd, proposalIds: durableProposalIds });
      return { prunedRefCount: 1, registryEntryRemoved: true };
    },
  } as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async root => root);
  const result = await controller.pruneThreadHistories(project, [
    { threadId: "deferred" },
    {
      durableProposalIds: [
        { proposalIds: ["api-proposal"], rootId: "api" },
        { proposalIds: ["web-proposal"], rootId: "web" },
      ],
      threadId: "eligible",
    },
  ]);
  assert.deepEqual(result.deferredIdentities, [{ threadId: "deferred" }]);
  assert.deepEqual(pruned, ["C:/repo/api:eligible", "C:/repo/web:eligible"]);
  // Rows keep the root id they were written under, so every member sees all of them.
  assert.deepEqual(durableByRepository, [
    { cwd: "C:/repo/api", proposalIds: ["api-proposal", "web-proposal"] },
    { cwd: "C:/repo/web", proposalIds: ["api-proposal", "web-proposal"] },
  ]);
  assert.equal(result.prunedRefCount, 2);
});

test("landed proposal retention reaches durable rows filed under a root id the project renamed", async () => {
  const project = createWorkspace("C:/repo/api", "C:/repo/web");
  const calls: Array<{ cwd: string; threads: ReadonlyArray<{ durableProposalIds: readonly string[]; threadId: string }> }> = [];
  const controller = new WorkbenchWorkspaceGitArcController({
    pruneLandedProposals: async (input: { cwd: string; threads: ReadonlyArray<{ durableProposalIds: readonly string[]; threadId: string }> }) => {
      calls.push(input);
      return 0;
    },
  } as unknown as WorkbenchGitCheckpointController, new WorkbenchThreadTransitionCoordinator(), async root => root);
  await controller.pruneLandedProposals(project, [{
    durableProposalIds: [{ proposalIds: ["before-rename"], rootId: "old-name" }, { proposalIds: ["after-rename"], rootId: "api" }],
    threadId: "live",
  }]);
  const threads = [{ durableProposalIds: ["before-rename", "after-rename"], threadId: "live" }];
  assert.deepEqual(calls, [{ cwd: "C:/repo/api", threads }, { cwd: "C:/repo/web", threads }]);
});

function createNestedRootController(options: { snapshots?: WorkbenchGitClaimSnapshot[] } = {}) {
  const local = new FakeLocalGitArcController();
  const controller = new WorkbenchWorkspaceGitArcController(
    local as unknown as WorkbenchGitCheckpointController,
    new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath,
    options.snapshots ? (snapshot) => options.snapshots!.push(snapshot) : null,
    async ({ scopePaths }) => scopePaths,
  );
  return { controller, local };
}

const nestedClaims = (addPaths: string[]) => ({
  action: "planClaims" as const, inherit: false, start: true, intentName: "lab work", addPaths, removePaths: [], adoptPaths: [], roots: [],
});

test("nested worktree paths join the worktree's arc while main paths read like a single repository", async () => {
  const { controller, local } = createNestedRootController();
  const project = createNestedWorktreeProject("C:/repo/main");
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  await controller.execute(project, { ...identity, ...nestedClaims(["src/main.ts", ".worktrees/lab/src/lab.ts", "lab:src/other.ts"]) });
  assert.deepEqual(local.claimEditCalls.map(({ addPaths, cwd }) => ({ addPaths, cwd })), [
    { addPaths: [path.resolve("C:/repo/main/src/main.ts")], cwd: "C:/repo/main" },
    {
      addPaths: [path.resolve("C:/repo/main/.worktrees/lab/src/lab.ts"), path.resolve("C:/repo/main/.worktrees/lab/src/other.ts")],
      cwd: "C:/repo/main/.worktrees/lab",
    },
  ]);
  const lifecycle = await controller.findLifecycleState(project, "thread-one");
  assert.deepEqual([...lifecycle?.claimedPaths ?? []].sort(), ["lab:src/lab.ts", "lab:src/other.ts", "src/main.ts"]);

  const fresh = createNestedRootController().controller;
  const mainOnly = await fresh.execute(project, { ...identity, ...nestedClaims(["src/solo.ts"]) }) as Record<string, unknown>;
  assert.equal("members" in mainOnly, false);
  assert.equal("rootId" in mainOnly, false);
  assert.deepEqual(mainOnly.scopePaths, ["src/solo.ts"]);
});

test("status reads a nested worktree only once the thread holds arc state there", async () => {
  const { controller, local } = createNestedRootController();
  const project = createNestedWorktreeProject("C:/repo/main");
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  const reads: string[] = [];
  Object.assign(local, {
    readStatus: async (input: { cwd: string }) => {
      reads.push(input.cwd);
      return { pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: ["loose.ts"], recovery: [], unavailableRecovery: [] };
    },
  });
  const status = async () => GitArcStatusSchema.parse(await controller.execute(project, { ...identity, action: "arcStatus", full: [] }));
  await controller.execute(project, { ...identity, ...nestedClaims(["src/main.ts"]) });
  assert.deepEqual((await status()).unclaimedDirt, ["loose.ts"]);
  assert.deepEqual(reads, ["C:/repo/main"]);
  reads.length = 0;
  await controller.execute(project, { ...identity, ...nestedClaims(["src/main.ts", "lab:src/lab.ts"]) });
  assert.deepEqual((await status()).unclaimedDirt, ["lab:loose.ts", "loose.ts"]);
  assert.deepEqual(reads.sort(), ["C:/repo/main", "C:/repo/main/.worktrees/lab"]);
});

test("unnamed proposals belong to the root their paths name, defaulting to the caller's root", async () => {
  const { controller } = createNestedRootController();
  const project = createNestedWorktreeProject("C:/repo/main");
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  await controller.execute(project, { ...identity, ...nestedClaims(["src/main.ts", "lab:src/lab.ts"]) });
  const proposal = { ...identity, action: "proposalCreate" as const, amend: false, description: "", title: "change" };
  const lab = await controller.execute(project, { ...proposal, paths: [".worktrees/lab/src/lab.ts"] }) as { paths: string[]; rootId: string };
  assert.deepEqual({ paths: lab.paths, rootId: lab.rootId }, { paths: ["src/lab.ts"], rootId: "lab" });
  // Main-root proposals read like a single repository's, with no root id.
  const main = await controller.execute(project, proposal) as { paths: string[]; rootId?: string };
  assert.deepEqual({ paths: main.paths, rootId: main.rootId }, { paths: ["src/main.ts"], rootId: undefined });
});

test("a claim-view mirror reads only the repository containing its directory", async () => {
  const { controller, local } = createNestedRootController();
  const project = createNestedWorktreeProject("C:/repo/main");
  const views: string[] = [];
  Object.assign(local, { readClaimView: async (input: { cwd: string }) => { views.push(input.cwd); return { repoRoot: input.cwd }; } });
  const tree = { cwd: project.cwd, threadId: "thread-one", action: "arcTree" as const, include: "live" as const, paths: [] };
  await controller.execute(project, { ...tree, into: "C:/repo/main/.worktrees/lab/.mirror" });
  await controller.execute(project, { ...tree, into: "C:/repo/main/.mirror" });
  assert.deepEqual(views, ["C:/repo/main/.worktrees/lab", "C:/repo/main"]);
});

test("nested worktree claim stats belong to the worktree's own project", async () => {
  const snapshots: WorkbenchGitClaimSnapshot[] = [];
  const { controller } = createNestedRootController({ snapshots });
  const project = createNestedWorktreeProject("C:/repo/main");
  await controller.execute(project, { cwd: project.cwd, threadId: "thread-one", ...nestedClaims(["src/main.ts", "lab:src/lab.ts"]) });
  assert.deepEqual(snapshots.map(({ projectId, roots }) => ({ projectId, roots })), [
    { projectId: "main-project", roots: [{ paths: ["src/main.ts"], rootId: "main" }] },
    { projectId: "lab-project", roots: [{ paths: ["src/lab.ts"], rootId: "lab-checkout" }] },
  ]);
});

test("nested worktree files follow the worktree's own ignore rules, not the containing checkout's", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-nested-claims-");
  context.after(async () => await temporary.dispose());
  const main = path.join(await realpath(temporary.path), "main");
  const lab = path.join(main, ".worktrees", "lab");
  await mkdir(main);
  const git = async (cwd: string, ...args: string[]) => await execFileAsync("git", args, { cwd });
  const commit = async (cwd: string, message: string) => await git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
  await git(main, "init", "-q");
  await writeFile(path.join(main, ".gitignore"), ".worktrees/\n*.tmp\n", "utf8");
  await git(main, "add", ".gitignore");
  await commit(main, "main ignores");
  await git(main, "worktree", "add", "-q", "-b", "lab", lab);
  await writeFile(path.join(lab, "keep.log"), "tracked\n", "utf8");
  await git(lab, "add", "keep.log");
  await writeFile(path.join(lab, ".gitignore"), ".worktrees/\n*.log\n", "utf8");
  await git(lab, "add", ".gitignore");
  await commit(lab, "lab ignores");
  const project = createNestedWorktreeProject(main);
  const { controller } = createNestedRootController();
  await controller.execute(project, { cwd: main, threadId: "thread-one", ...nestedClaims(["lab:src/lab.ts"]) });
  const allowed = [path.join(lab, "src", "lab.ts"), path.join(lab, "debug.log"), path.join(main, "scratch.tmp")];
  const uncovered = [path.join(lab, "src", "other.ts"), path.join(lab, "notes.tmp"), path.join(lab, "keep.log")];
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "thread-one", [...allowed, ...uncovered])), {
    allowed: false, pendingProposals: [], uncoveredPaths: uncovered,
  });
});

test("submodule files are claimed in the submodule's own arc and follow its ignore rules", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-submodule-claims-");
  context.after(async () => await temporary.dispose());
  const main = path.join(await realpath(temporary.path), "main");
  const inner = path.join(main, "public");
  await mkdir(inner, { recursive: true });
  const git = async (cwd: string, ...args: string[]) => await execFileAsync("git", args, { cwd });
  const commit = async (cwd: string, message: string) => await git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
  await git(main, "init", "-q");
  await git(inner, "init", "-q");
  await writeFile(path.join(inner, ".gitignore"), "*.log\n", "utf8");
  await git(inner, "add", ".gitignore");
  await commit(inner, "public ignores");
  await writeFile(path.join(main, ".gitmodules"), "[submodule \"public\"]\n\tpath = public\n", "utf8");
  await git(main, "add", ".gitmodules", "public");
  await commit(main, "add public");
  const mainRoot = { id: "main", name: "main", root: main, rootPath: main };
  const project = await withNestedGitRoots({
    cwd: main,
    project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("main-project"), kind: "git", root: main, rootPath: main, roots: [mainRoot] },
    root: mainRoot,
  }, []);
  const { controller, local } = createNestedRootController();
  await controller.execute(project, { cwd: main, threadId: "thread-one", ...nestedClaims(["tools/deploy.ps1", "public", "public:src/api.ts"]) });
  assert.deepEqual(local.claimEditCalls.map(({ addPaths, cwd }) => ({ addPaths, cwd: path.resolve(cwd) })), [
    { addPaths: [inner, path.join(main, "tools", "deploy.ps1")], cwd: main },
    { addPaths: [path.join(inner, "src", "api.ts")], cwd: inner },
  ]);
  // The pin claim in main admits no edits inside public; only public's own claims do.
  const allowed = [path.join(inner, "src", "api.ts"), path.join(inner, "debug.log")];
  const uncovered = [path.join(inner, "src", "other.ts")];
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "thread-one", [...allowed, ...uncovered])), {
    allowed: false, pendingProposals: [], uncoveredPaths: uncovered,
  });
});

function createSubmoduleProject(main: string): AgentEndpointProjectResolution {
  const mainRoot = { id: "main", name: "main", root: main, rootPath: main };
  const submodule = (id: string, relativePath: string, keep: NestedGitSubmoduleKeep): NestedGitRoot => ({
    id, name: id, relativePath, root: `${main}/${relativePath}`, rootPath: `${main}/${relativePath}`,
    nested: { ...keep, containingRootId: "main", projectId: null, rootId: null },
  });
  const roots = [
    mainRoot,
    submodule("public", "public", { kind: "submodule", mode: "commits", pinned: true, registeredBy: main }),
    submodule("notes", "notes", { kind: "submodule", mode: "commits", pinned: false, registeredBy: main }),
    submodule("blitz", "vendor/blitz", { kind: "submodule", mode: "patch", patch: "vendor/patches/blitz.patch", registeredBy: main }),
  ];
  return {
    cwd: main,
    project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("main-project"), kind: "git", root: main, rootPath: main, roots },
    root: mainRoot,
  };
}

test("a patch file is how its submodule lands, so no claim may cover it", async () => {
  const { controller, local } = createNestedRootController();
  const project = createSubmoduleProject("C:/repo/main");
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  for (const covering of ["vendor/patches/blitz.patch", "vendor/patches", "*vendor/patches/blitz.patch"]) {
    const adopting = covering.startsWith("*");
    const claims = adopting ? { ...nestedClaims([]), adoptPaths: [covering.slice(1)] } : nestedClaims([covering]);
    await assert.rejects(controller.execute(project, { ...identity, ...claims }), (error: unknown) => (
      error instanceof GitArcRejectionError && error.rejection.reason === "nestedRecordPath" && /blitz\.patch is how blitz lands/u.test(error.message)
    ));
  }
  assert.deepEqual(local.claimEditCalls, []);
  await controller.execute(project, { ...identity, ...nestedClaims(["vendor/patches/readme.md", "blitz:src/dom.rs"]) });
  assert.deepEqual(local.claimEditCalls.map(({ cwd }) => cwd), ["C:/repo/main", "C:/repo/main/vendor/blitz"]);
});

test("a claim-view mirror carries the submodules beneath its repository, never one holding it", async () => {
  const { controller, local } = createNestedRootController();
  const project = createSubmoduleProject("C:/repo/main");
  const views: string[] = [];
  Object.assign(local, { readClaimView: async (input: { cwd: string }) => { views.push(input.cwd); return { repoRoot: input.cwd }; } });
  const tree = { cwd: project.cwd, threadId: "thread-one", action: "arcTree" as const, include: "live" as const, paths: [] };
  await controller.execute(project, { ...tree, into: "C:/repo/main/.mirror" });
  // The holding repository comes first; it owns the mirror directory.
  assert.deepEqual([views[0], views.slice(1).sort()], ["C:/repo/main", ["C:/repo/main/notes", "C:/repo/main/public", "C:/repo/main/vendor/blitz"]]);
  views.length = 0;
  await controller.execute(project, { ...tree, into: "C:/repo/main/vendor/blitz/.mirror" });
  assert.deepEqual(views, ["C:/repo/main/vendor/blitz"]);
});

test("a submodule's folder names its pin in the containing repository unless qualified with the submodule itself", async () => {
  const { controller, local } = createNestedRootController();
  const project = createSubmoduleProject("C:/repo/main");
  await controller.execute(project, { cwd: project.cwd, threadId: "thread-one", ...nestedClaims(["public", "main:notes", "blitz:."]) });
  assert.deepEqual(local.claimEditCalls.map(({ addPaths, cwd }) => ({ addPaths, cwd })), [
    { addPaths: [path.resolve("C:/repo/main/notes"), path.resolve("C:/repo/main/public")], cwd: "C:/repo/main" },
    { addPaths: [path.resolve("C:/repo/main/vendor/blitz")], cwd: "C:/repo/main/vendor/blitz" },
  ]);
});

test("status always reads submodules, and reports only the pins the containing repository records", async () => {
  const { controller, local } = createNestedRootController();
  const project = createSubmoduleProject("C:/repo/main");
  const identity = { cwd: project.cwd, threadId: "thread-one" };
  const reads: string[] = [];
  Object.assign(local, {
    readStatus: async (input: { cwd: string }) => {
      reads.push(input.cwd);
      const unclaimedDirt = input.cwd === "C:/repo/main" ? ["loose.ts", "public", "notes", "vendor/blitz", "vendor/patches/blitz.patch"] : ["inner.ts"];
      return { pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt, recovery: [], unavailableRecovery: [] };
    },
  });
  await controller.execute(project, { ...identity, ...nestedClaims(["src/main.ts"]) });
  const status = GitArcStatusSchema.parse(await controller.execute(project, { ...identity, action: "arcStatus", full: [] }));
  assert.deepEqual(reads.sort(), ["C:/repo/main", "C:/repo/main/notes", "C:/repo/main/public", "C:/repo/main/vendor/blitz"]);
  assert.deepEqual([...status.unclaimedDirt].sort(), ["blitz:inner.ts", "loose.ts", "notes:inner.ts", "public", "public:inner.ts"]);
});

test("accepted submodule proposals record their pin once the batch lands, and a detached submodule refuses acceptance", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-submodule-accept-");
  context.after(async () => await temporary.dispose());
  const main = path.join(await realpath(temporary.path), "main");
  const inner = path.join(main, "public");
  await mkdir(inner, { recursive: true });
  const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  for (const repo of [main, inner]) {
    await git(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) await git(repo, "config", key!, value!);
  }
  await git(inner, "commit", "-q", "--allow-empty", "-m", "public base");
  await writeFile(path.join(main, ".gitmodules"), "[submodule \"public\"]\n\tpath = public\n", "utf8");
  await git(main, "add", ".gitmodules", "public");
  await git(main, "commit", "-q", "-m", "add public");
  const mainRoot = { id: "main", name: "main", root: main, rootPath: main };
  const project = await withNestedGitRoots({
    cwd: main,
    project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("main-project"), kind: "git", root: main, rootPath: main, roots: [mainRoot] },
    root: mainRoot,
  }, []);
  const { controller, local } = createNestedRootController();
  const landings: string[] = [];
  Object.assign(local, {
    captureAcceptanceWorktree: async () => ({}),
    commitProposals: async (input: { cwd: string; entries: Array<{ proposalId: string; title: string }> }) => {
      for (const entry of input.entries) {
        await git(input.cwd, "commit", "-q", "--allow-empty", "-m", entry.title);
        landings.push(entry.proposalId);
      }
      return { failed: null, landed: input.entries.map(({ proposalId }) => ({ paths: ["src/api.ts"], proposalId, status: "committed" })) };
    },
  });
  const accept = async (title: string) => {
    const { proposalId } = await local.createProposal({ cwd: inner, paths: ["src/api.ts"] });
    return await controller.commitProposals(project, {
      action: "proposalCommitMany", cwd: main, threadId: "thread-one",
      entries: [{ description: "", includeNewer: false, proposalId, title }],
    });
  };

  const accepted = await accept("fix login redirect");
  assert.equal(accepted.failed, null);
  assert.deepEqual(accepted.landed.map(receipt => receipt.nestedRecord), [{ kind: "bump", into: "main", failure: null }]);
  assert.equal(await git(main, "log", "-1", "--format=%B"), "bump public\n\n- public: fix login redirect");
  assert.equal(await git(main, "rev-parse", "HEAD:public"), await git(inner, "rev-parse", "HEAD"));

  await git(inner, "checkout", "-q", "--detach");
  const detached = await accept("lost on update");
  assert.ok(detached.failed?.error instanceof GitArcRejectionError);
  assert.equal(detached.failed.error.rejection.reason, "nestedDetachedHead");
  assert.deepEqual({ landed: detached.landed, landings: landings.length }, { landed: [], landings: 1 });
});

test("accepted patch-mode proposals land as patch-file commits under their own titles", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-patch-accept-");
  context.after(async () => await temporary.dispose());
  const main = path.join(await realpath(temporary.path), "main");
  const inner = path.join(main, "vendor", "blitz");
  await mkdir(inner, { recursive: true });
  const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  for (const repo of [main, inner]) {
    await git(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) await git(repo, "config", key!, value!);
  }
  await writeFile(path.join(inner, "dom.rs"), "upstream\n", "utf8");
  await git(inner, "add", "dom.rs");
  await git(inner, "commit", "-q", "-m", "upstream release");
  const pin = await git(inner, "rev-parse", "HEAD");
  await git(inner, "checkout", "-q", "-b", "workbench/patch", await deriveBaseline(new WorkbenchGitRepository(inner), pin, Buffer.alloc(0)));
  await writeFile(path.join(main, ".gitmodules"), "[submodule \"blitz\"]\n\tpath = vendor/blitz\n\tworkbench-patch = vendor/patches/blitz.patch\n", "utf8");
  await git(main, "add", ".gitmodules");
  await git(main, "update-index", "--add", "--cacheinfo", `160000,${pin},vendor/blitz`);
  await git(main, "commit", "-q", "-m", "add blitz");
  const mainRoot = { id: "main", name: "main", root: main, rootPath: main };
  const project = await withNestedGitRoots({
    cwd: main,
    project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("main-project"), kind: "git", root: main, rootPath: main, roots: [mainRoot] },
    root: mainRoot,
  }, []);
  const { controller, local } = createNestedRootController();
  Object.assign(local, {
    captureAcceptanceWorktree: async () => ({}),
    commitProposals: async (input: { cwd: string; entries: Array<{ proposalId: string; title: string }> }) => {
      for (const entry of input.entries) {
        await writeFile(path.join(input.cwd, "dom.rs"), `${entry.title}\n`, "utf8");
        await git(input.cwd, "commit", "-q", "-am", entry.title);
      }
      return { failed: null, landed: input.entries.map(({ proposalId }) => ({ paths: ["dom.rs"], proposalId, status: "committed" })) };
    },
  });
  const { proposalId } = await local.createProposal({ cwd: inner, paths: ["dom.rs"] });
  const accepted = await controller.commitProposals(project, {
    action: "proposalCommitMany", cwd: main, threadId: "thread-one",
    entries: [{ description: "", includeNewer: false, proposalId, title: "fix dom layout" }],
  });
  assert.deepEqual(accepted.landed.map(receipt => receipt.nestedRecord), [
    { kind: "patch", into: "main", patch: "vendor/patches/blitz.patch", failure: null },
  ]);
  assert.equal(await git(main, "log", "-1", "--format=%s"), "fix dom layout");
  assert.equal(await git(main, "rev-parse", "HEAD:vendor/blitz"), pin);
  assert.match(await git(main, "show", "HEAD:vendor/patches/blitz.patch"), /\+fix dom layout/u);
});

test("a thread's scratch folder needs no claim, while unclaimed project files still do", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-scratch-claims-");
  context.after(async () => await temporary.dispose());
  const base = await realpath(temporary.path);
  const repo = path.join(base, "repo");
  const scratch = path.join(base, "scratch", "thread-one");
  await mkdir(repo);
  await mkdir(scratch, { recursive: true });
  const git = async (...args: string[]) => await execFileAsync("git", ["-C", repo, ...args], { windowsHide: true });
  await git("init", "-q");
  await writeFile(path.join(repo, "mine.ts"), "export {};\n", "utf8");
  await git("add", ".");
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "base");
  const root = { id: "repo", name: "repo", root: repo, rootPath: repo };
  const project: AgentEndpointProjectResolution = {
    cwd: repo, project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("repo"), kind: "git", root: repo, rootPath: repo, roots: [root] }, root,
  };
  const controller = new WorkbenchWorkspaceGitArcController(new WorkbenchGitCheckpointControllerImpl(), new WorkbenchThreadTransitionCoordinator(), async rootPath => rootPath);
  await controller.execute(project, GitCheckpointRequestSchema.parse({ action: "planStart", cwd: repo, intentName: "mine", paths: ["mine.ts"], threadId: "thread-one" }));
  const script = path.join(scratch, "tools", "cost.mjs");
  const loose = path.join(repo, "loose.ts");

  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "thread-one", [script, loose], { freeRoots: [scratch] })), {
    allowed: false, pendingProposals: [], uncoveredPaths: [loose],
  });
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "thread-one", [script], { freeRoots: [scratch] })), {
    allowed: true, pendingProposals: [], uncoveredPaths: [],
  });
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "thread-one", [path.join(base, "scratch", "thread-two", "x.md")], { freeRoots: [scratch] })).uncoveredPaths,
    [path.join(base, "scratch", "thread-two", "x.md")], "another thread's scratch is not this one's");
});

test("claim checks tell a shell tool which paths it may write, claim, or must leave alone", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-claim-check-");
  context.after(async () => await temporary.dispose());
  const repo = await realpath(temporary.path);
  const git = async (...args: string[]) => await execFileAsync("git", ["-C", repo, ...args], { windowsHide: true });
  await git("init", "-q");
  for (const file of ["mine.ts", "theirs.ts", "loose.ts", "proposed.ts", "sliced.ts", "free.ts", "briefed.ts"]) await writeFile(path.join(repo, file), "export {};\n", "utf8");
  await writeFile(path.join(repo, ".gitignore"), "*.log\n", "utf8");
  await git("add", ".");
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "base");
  const root = { id: "repo", name: "repo", root: repo, rootPath: repo };
  const project: AgentEndpointProjectResolution = {
    cwd: repo, project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("repo"), kind: "git", root: repo, rootPath: repo, roots: [root] }, root,
  };
  const local = new WorkbenchGitCheckpointControllerImpl();
  const controller = new WorkbenchWorkspaceGitArcController(local, new WorkbenchThreadTransitionCoordinator(), async rootPath => rootPath);
  const start = async (threadId: string, intentName: string, paths: string[]) => await controller.execute(project, GitCheckpointRequestSchema.parse({
    action: "planStart", cwd: repo, intentName, paths, threadId,
  }));
  await start("other", "their work", ["theirs.ts"]);
  await controller.execute(project, GitCheckpointRequestSchema.parse({
    action: "plan", cwd: repo, intentName: "briefed lane", paths: ["briefed.ts"], threadId: "planner",
  }));
  await start("caller", "my work", ["mine.ts", "proposed.ts", "sliced.ts"]);
  await writeFile(path.join(repo, "proposed.ts"), "export const proposed = 1;\n", "utf8");
  const proposal = await local.createProposal({ cwd: repo, threadId: "caller", title: "propose", description: "" });
  await writeFile(path.join(repo, "loose.ts"), "export const loose = 1;\n", "utf8");
  const moved = path.join(repo, "src", "moved.wts");
  const requested = ["mine.ts", "theirs.ts", "loose.ts", "proposed.ts", "sliced.ts", "free.ts", "briefed.ts", moved, "debug.log"];
  const thread = (denial: string | null) => ({
    editDenial: async () => denial,
    sliceHolds: async (paths: string[]) => [{ paths: paths.filter(candidate => candidate.endsWith("sliced.ts")), sliceId: "slice-1" }],
  });

  assert.deepEqual(await controller.checkClaimPaths(project, "caller", requested, thread(null)), {
    denial: null,
    paths: [
      { path: "mine.ts", state: "claimed" },
      { owner: "their work", path: "theirs.ts", state: "held", threadId: "other" },
      { path: "loose.ts", state: "dirty" },
      { path: "proposed.ts", proposalId: proposal.proposalId, state: "frozen" },
      { path: "sliced.ts", sliceId: "slice-1", state: "sliced" },
      { path: "free.ts", state: "unclaimed" },
      { owner: "briefed lane", path: "briefed.ts", state: "planned", threadId: "planner" },
      { path: moved, state: "unclaimed" },
      { path: "debug.log", state: "ignored" },
    ],
  });
  assert.equal((await controller.checkClaimPaths(project, "caller", ["free.ts"], thread("Inspect denies edits."))).denial, "Inspect denies edits.");
  const idle = await controller.checkClaimPaths(project, "idle", ["free.ts", "debug.log"], thread(null));
  assert.match(idle.denial ?? "", /no active arc/u);
  assert.deepEqual(idle.paths.map(({ state }) => state), ["unclaimed", "ignored"]);
  assert.equal((await controller.checkClaimPaths(project, "idle", ["debug.log"], thread(null))).denial, null, "ignored files need no arc");
});

test("process documents hide, back up and restore in each document's own repository, through the real request schema", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-process-documents-");
  context.after(async () => await temporary.dispose());
  const base = await realpath(temporary.path);
  const [api, web, plain] = [path.join(base, "api"), path.join(base, "web"), path.join(base, "plain")];
  await mkdir(plain);
  for (const repository of [api, web]) {
    await execFileAsync("git", ["init", "-q", repository], { windowsHide: true });
    await execFileAsync("git", ["-C", repository, "config", "user.name", "fixture"], { windowsHide: true });
    await execFileAsync("git", ["-C", repository, "config", "user.email", "fixture@example.com"], { windowsHide: true });
  }
  const project = createWorkspace(api, web);
  const controller = new WorkbenchWorkspaceGitArcController(
    new WorkbenchGitCheckpointControllerImpl(), new WorkbenchThreadTransitionCoordinator(), async rootPath => rootPath,
  );
  const status = async (repository: string) => (await execFileAsync("git", ["-C", repository, "status", "--porcelain", "--untracked-files=all"], { windowsHide: true })).stdout;
  const [notes, plan] = [path.join(api, "notes.md"), path.join(web, "plan.md")];
  const listed = ["notes.md", "web:plan.md"];
  await writeFile(notes, "notes\n", "utf8");
  await writeFile(plan, "plan\n", "utf8");

  await controller.admitProcessDocuments(project, "thread", listed);
  assert.equal(await status(api), "");
  assert.equal(await status(web), "");
  assert.equal((await controller.backupProcessDocuments(project, "thread", listed)).length, 2);
  assert.deepEqual(await controller.backupProcessDocuments(project, "thread", listed), []);

  await writeFile(notes, "mangled\n", "utf8");
  await writeFile(plan, "mangled\n", "utf8");
  await controller.execute(project, GitCheckpointRequestSchema.parse({
    action: "restore", checkpointCommit: "process-documents", cwd: project.cwd, paths: listed, threadId: "thread",
  }));
  assert.equal(await readFile(notes, "utf8"), "notes\n");
  assert.equal(await readFile(plan, "utf8"), "plan\n");

  await controller.admitProcessDocuments(project, "thread", ["notes.md"]);
  assert.equal(await status(api), "");
  assert.match(await status(web), /plan\.md/u, "dropping a document unhides it in its own repository");

  const withoutRepository = new WorkbenchWorkspaceGitArcController(
    new WorkbenchGitCheckpointControllerImpl(), new WorkbenchThreadTransitionCoordinator(), async rootPath => rootPath === plain ? null : rootPath,
  );
  const mixed = createWorkspace(api, plain);
  await withoutRepository.admitProcessDocuments(mixed, "thread", ["notes.md", "web:loose.md"]);
  assert.equal(await status(api), "", "a root without a repository only skips hiding");
  assert.equal((await withoutRepository.backupProcessDocuments(mixed, "thread", ["web:loose.md"])).length, 0);
});

test("workspace selected restore routes proposal ids to their repository and never turns an explicit ref into a ref-free restore", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-selected-restore-");
  context.after(async () => await temporary.dispose());
  const base = await realpath(temporary.path);
  const [api, web] = [path.join(base, "api"), path.join(base, "web")];
  const local = new WorkbenchGitCheckpointControllerImpl();
  const identity = { threadId: "thread" };
  for (const [repository, files] of [[api, ["a.txt"]], [web, ["b.txt", "c.txt"]]] as const) {
    await execFileAsync("git", ["init", "-q", repository], { windowsHide: true });
    for (const [key, value] of [["user.name", "fixture"], ["user.email", "fixture@example.com"], ["core.autocrlf", "false"]]) {
      await execFileAsync("git", ["-C", repository, "config", key!, value!], { windowsHide: true });
    }
    for (const file of files) await writeFile(path.join(repository, file), "original\n", "utf8");
    await execFileAsync("git", ["-C", repository, "add", "."], { windowsHide: true });
    await execFileAsync("git", ["-C", repository, "commit", "-q", "-m", "base"], { windowsHide: true });
    const plan = await local.createPlan({ ...identity, cwd: repository, intentName: "Restore", paths: [...files] });
    await local.startArc({ ...identity, checkpointCommit: plan.checkpointCommit, cwd: repository });
  }
  const project = createWorkspace(api, web);
  const controller = new WorkbenchWorkspaceGitArcController(local, new WorkbenchThreadTransitionCoordinator(), async rootPath => rootPath);
  const restore = async (input: { checkpointCommit?: string; paths: string[] }) => await controller.execute(project, GitCheckpointRequestSchema.parse({
    ...identity, ...input, action: "restore", cwd: project.cwd,
  }));

  await writeFile(path.join(web, "b.txt"), "proposed\n", "utf8");
  const proposal = await local.createProposal({ ...identity, cwd: web, description: "", paths: ["b.txt"], title: "Proposed" });
  await writeFile(path.join(api, "a.txt"), "experiment\n", "utf8");
  await writeFile(path.join(web, "b.txt"), "experiment\n", "utf8");
  await writeFile(path.join(web, "c.txt"), "experiment\n", "utf8");

  await assert.rejects(restore({ checkpointCommit: proposal.proposalId, paths: ["a.txt", "web:b.txt"] }), /missing the current ref for api/u);
  assert.equal(await readFile(path.join(api, "a.txt"), "utf8"), "experiment\n", "another root's path never falls back to its baseline");

  await restore({ checkpointCommit: proposal.proposalId, paths: ["web:b.txt"] });
  assert.equal(await readFile(path.join(web, "b.txt"), "utf8"), "proposed\n");

  await restore({ paths: ["a.txt", "web:c.txt"] });
  assert.equal(await readFile(path.join(api, "a.txt"), "utf8"), "original\n");
  assert.equal(await readFile(path.join(web, "c.txt"), "utf8"), "original\n");
});

test("machine roots claim existing files by absolute path, admit scratch edits, and leave repositories their visible files", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-arc-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  await mkdir(path.join(drive, "notes"), { recursive: true });
  await mkdir(path.join(drive, "repo", "cache"), { recursive: true });
  await execFileAsync("git", ["init", "-q", path.join(drive, "repo")], { windowsHide: true });
  await writeFile(path.join(drive, "repo", ".gitignore"), "cache/\n", "utf8");
  const cached = path.join(drive, "repo", "cache", "data.txt");
  await writeFile(cached, "cached\n", "utf8");
  const config = path.join(drive, "notes", "config.txt");
  await writeFile(config, "original\n", "utf8");
  const fresh = path.join(drive, "notes", "fresh.txt");
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  const scratchRoot = { id: "daemon", name: "daemon", root: daemonWorkspaceRoot, rootPath: daemonWorkspaceRoot };
  const machineRoot = { id: "m", machine: true as const, name: "m", root: drive, rootPath: drive };
  const project: AgentEndpointProjectResolution = {
    cwd: daemonWorkspaceRoot,
    project: {
      id: fixtureIdentitySchemas.ProjectIdSchema.parse("daemon"), kind: "daemon",
      root: daemonWorkspaceRoot, rootPath: daemonWorkspaceRoot, roots: [scratchRoot, machineRoot],
    },
    root: scratchRoot,
  };
  // Scratch sits inside a repository here, as a data root may; it must still never become an arc member.
  const enclosingRepository = path.join(temporary.path, "enclosing-repository-that-must-stay-untouched");
  const controller = new WorkbenchWorkspaceGitArcController(
    new WorkbenchGitCheckpointControllerImpl(), new WorkbenchThreadTransitionCoordinator(),
    async (rootPath) => rootPath === drive ? drive : enclosingRepository,
  );
  const identity = { cwd: daemonWorkspaceRoot, threadId: "machine-thread" };
  const display = (absolute: string) => path.resolve(absolute).replace(/\\/gu, "/");

  await controller.execute(project, {
    action: "planStart", adoptPaths: [], intentDescription: "", intentName: "Machine", paths: [config, cached, fresh], roots: [], ...identity,
  });
  await writeFile(config, "changed\n", "utf8");
  await writeFile(cached, "recached\n", "utf8");
  await writeFile(fresh, "created after claiming\n", "utf8");
  assert.deepEqual((await controller.findLifecycleState(project, "machine-thread"))?.claimedPaths, [display(config), display(fresh), display(cached)].sort());
  const machine = new WorkbenchGitRepository(drive);
  const baseline = await machine.readTreeFiles("HEAD", ["notes/config.txt", "repo/cache/data.txt"]);
  assert.equal(baseline.get("notes/config.txt")?.bytes.toString("utf8"), "original\n");
  assert.equal(baseline.get("repo/cache/data.txt")?.bytes.toString("utf8"), "cached\n");
  assert.deepEqual(await machine.listWorktreeChangedPaths("HEAD", ["notes/config.txt", "repo/cache/data.txt"]), ["notes/config.txt", "repo/cache/data.txt"]);

  const other = path.join(drive, "notes", "other.txt");
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "machine-thread", [config, path.join(daemonWorkspaceRoot, "tmp.txt"), other])), {
    allowed: false, pendingProposals: [], uncoveredPaths: [other],
  });
  // Claimed folders become file claims, so deleting a machine folder is admitted by those files, inside nested repositories too.
  const archive = path.join(drive, "notes", "archive");
  await mkdir(archive);
  await writeFile(path.join(archive, "old.txt"), "old\n", "utf8");
  await controller.execute(project, {
    action: "arcClaims", addPaths: [archive], adoptPaths: [], removePaths: [], roots: [], inherit: true, ...identity,
  });
  const cacheFolder = path.join(drive, "repo", "cache");
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "machine-thread", [archive, cacheFolder])), {
    allowed: true, pendingProposals: [], uncoveredPaths: [],
  });
  const stray = path.join(archive, "stray.txt");
  await writeFile(stray, "unclaimed\n", "utf8");
  assert.deepEqual(withoutClaimedPaths(await controller.checkActiveClaimPaths(project, "machine-thread", [archive])), {
    allowed: false, pendingProposals: [], uncoveredPaths: [stray],
  });
  await rm(stray);
  await assert.rejects(controller.execute(project, {
    action: "arcClaims", addPaths: [path.join(drive, "repo", "file.txt")], adoptPaths: [], removePaths: [], roots: [], inherit: true, ...identity,
  }), /visible to the Git repository/u);
  await assert.rejects(controller.execute(project, {
    action: "arcClaims", addPaths: [path.join(daemonWorkspaceRoot, "tmp.txt")], adoptPaths: [], removePaths: [], roots: [], inherit: true, ...identity,
  }), /daemon scratch/u);
  // Files created after claiming are untracked; arc reads must still see them.
  const comparison = await controller.execute(project, { action: "compare", refs: [], roots: [], ...identity }, { modifiedSince: 1 }) as { changes: Array<{ path: string }> };
  assert.deepEqual(comparison.changes.map(({ path: filePath }) => filePath).sort(), [display(config), display(fresh), display(cached)].sort());
  // Unnamed requests resolve to the machine repository the thread works in, never to scratch.
  const proposal = await controller.execute(project, {
    action: "proposalCreate", amend: false, description: "", title: "machine change", ...identity,
  }) as { paths: string[] };
  assert.deepEqual([...proposal.paths].sort(), ["notes/config.txt", "notes/fresh.txt", "repo/cache/data.txt"]);
});
