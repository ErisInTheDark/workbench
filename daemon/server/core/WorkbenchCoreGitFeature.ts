/*
 * Exports:
 * - default WorkbenchCoreGitFeature: build Git arcs (machine claims approved through the thread's approval mode), thread Git
 *   selections, arc transfers and thread mirrors, working-tree reads, Git peers (arc transfers and mirror installs checked
 *   against network grants), branch positions with upstream fetches and mirror counts, checkout object reads, ref moves and upstream pulls over shared worktree
 *   transitions, and this machine's Git version and its upgrade; opts the daemon's git processes into slow-run log lines and
 *   its arc roots into object maintenance.
 */
import os from "node:os";
import {
  ProjectIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema, type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import { NetworkGrant } from "workbench-shared/workbench/network/network-grants";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import { HistoryQuerySchema } from "../database/history/history-query-contract";
import { isPathWithinRoot } from "../lib/project-paths";
import { projectRoot } from "../lib/project-root";
import GitArcRegistry, { getGitArcLiveClaimPaths } from "../lib/workbench/git/GitArcRegistry";
import { enableGitObjectMaintenance } from "../lib/workbench/git/git-object-maintenance";
import { gitProcesses } from "../lib/workbench/git/GitProcessHost";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { GitArcThreadIdentityResolver } from "../lib/workbench/git/git-arc-thread-identity";
import type WorkbenchStatsController from "../stats/WorkbenchStatsController";
import type WorkbenchAgentContextController from "../agent/WorkbenchAgentContextController";
import type WorkbenchApprovalController from "../interactions/WorkbenchApprovalController";
import WorkbenchBranchPositionController from "../git/WorkbenchBranchPositionController";
import WorkbenchGitArcFeature, { type WorkbenchGitArcFeatureOptions } from "../git/WorkbenchGitArcFeature";
import WorkbenchGitCheckoutController from "../git/WorkbenchGitCheckoutController";
import WorkbenchGitMirrorController from "../git/WorkbenchGitMirrorController";
import WorkbenchGitPeerController from "../git/WorkbenchGitPeerController";
import { isNestedGitSubmoduleRoot, listNestedGitRoots } from "../git/nested-git-roots";
import { prepareWorkbenchShellExecution } from "../exec/host-shell-command";
import { getProcessNetworkRelay } from "../network/WorkbenchNetworkRelayController";
import WorkbenchGitRuntimeController from "../git/WorkbenchGitRuntimeController";
import { upgradeGitWithWinget, wingetAvailable } from "../git/winget-git-upgrade";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchProjectCreationController from "../project/WorkbenchProjectCreationController";
import type WorkbenchSubagentFeature from "../subagents/WorkbenchSubagentFeature";
import WorkbenchThreadGitFeature from "../thread/WorkbenchThreadGitFeature";
import type WorkbenchThreadStateFeature from "../thread/WorkbenchThreadStateFeature";
import type WorkbenchThreadWorkflowReader from "../thread/WorkbenchThreadWorkflowReader";
import WorkbenchWorkingTreeController from "../git/WorkbenchWorkingTreeController";
import type { createWorktreeGitTransitions } from "../git/worktree-git-transitions";
import type { WorkbenchCoreTranscript } from "./WorkbenchTurnRuntimeFeature";

export default class WorkbenchCoreGitFeature {
  readonly gitArc: WorkbenchGitArcFeature;
  readonly threadGit: WorkbenchThreadGitFeature;
  readonly workingTree: WorkbenchWorkingTreeController;
  readonly gitPeer: WorkbenchGitPeerController;
  readonly branchPositions: WorkbenchBranchPositionController;
  readonly gitCheckout: WorkbenchGitCheckoutController;
  readonly gitRuntime: WorkbenchGitRuntimeController;
  readonly mirrors: WorkbenchGitMirrorController;

  constructor(ports: {
    database: DaemonDatabaseRegistration;
    transcript: Pick<WorkbenchCoreTranscript, "read">;
    identities: DaemonRuntimeObjects["threadIdentity"];
    projectCatalog: WorkbenchProjectCatalogController;
    /** The installation's one creation owner, which also places folders cloned from peers. */
    projectCreation: Pick<WorkbenchProjectCreationController, "checkPlacement" | "createWith">;
    transitions: ReturnType<typeof createWorktreeGitTransitions>;
    /** The stamps those transitions' write leases bump. */
    writeStamps: NonNullable<WorkbenchGitArcFeatureOptions["writeStamps"]>;
    agentContext: Pick<WorkbenchAgentContextController, "publish">;
    threadWorkflow: Pick<WorkbenchThreadWorkflowReader, "readEditDenial">;
    /** Built after this feature, read at call time. */
    taskSlices: NonNullable<WorkbenchGitArcFeatureOptions["taskSliceFences"]>;
    /** Read at call time; the scratch owner is built after this feature. */
    scratchFolder: NonNullable<WorkbenchGitArcFeatureOptions["scratchFolder"]>;
    /** Built after this feature, read at call time. */
    threadState: () => WorkbenchThreadStateFeature | null;
    /**
     * Runs on the live generation's thread state, so a mutation that finishes during a reload publishes into the
     * replacement instead of its retired database.
     */
    publishThreadState(operation: (state: WorkbenchThreadStateFeature) => Promise<void>): Promise<void>;
    subagents: () => Pick<WorkbenchSubagentFeature, "findOwnedSubagentIdentity" | "resolveGitArcFamily" | "resolveGitArcPeer">;
    stats: () => Pick<WorkbenchStatsController, "observeClaimSnapshot"> | null;
    /** Built after this feature, read at call time; decides new machine claims through the thread's approval mode. */
    approvals: () => Pick<WorkbenchApprovalController, "request">;
    /** The thread's in-progress turn, so a claim approval sits on the turn that asked for it. */
    activeTurn(threadId: WorkbenchThreadId, harness: WorkbenchHarness): Promise<WorkbenchTurnId | null>;
    log: ProcessLogPort;
  }) {
    const { database, identities, projectCatalog, transitions, log } = ports;
    gitProcesses.reportSlowRuns(log);
    enableGitObjectMaintenance(log);
    const requireThreadState = (purpose: string) => {
      const state = ports.threadState();
      if (!state) throw new Error(`Thread state is not ready for Git arc ${purpose}.`);
      return state.controller;
    };
    const gitArc = this.gitArc = new WorkbenchGitArcFeature({
      identities,
      workflow: ports.threadWorkflow,
      taskSliceFences: ports.taskSlices,
      scratchFolder: ports.scratchFolder,
      legacyDiffStore: database,
      proposalDiffStore: {
        read: async identity => await database.readGitArcProposalDiff(identity),
        write: async (value, maxBytes) => await database.writeGitArcProposalDiff(value, maxBytes),
      },
      // Without permanent history facts a lifecycle read publishes every accepted proposal: slower, never missing one.
      readDurableProposalIds: async threadIds => {
        const state = ports.threadState();
        if (!state) return new Map();
        try { return await state.controller.readDurableProposalIds(threadIds); }
        catch (error) {
          log({ source: "GIT", subject: "durable proposal ids read", status: "failed", detail: "publishing every accepted proposal", error });
          return new Map();
        }
      },
      getThreadCreatedAt: async (projectId, threadId) => {
        const snapshot = await ports.transcript.read({ threadId, turnLimit: 1 });
        if (!snapshot) return null;
        if (snapshot.thread.project_id !== projectId) {
          throw new Error(`Managed thread ${threadId} does not belong to project ${projectId}.`);
        }
        return snapshot.thread.created_at;
      },
      getThreadClaimContext: async (projectId, threadId) => (
        await requireThreadState("ownership").getThreadClaimContext(projectId, threadId)
      ),
      listUnsettledThreads: async projectId => await requireThreadState("view listing").listUnsettledThreads(projectId),
      publishGitArcAcceptance: async (projectId, threadId, acceptance) => {
        await ports.publishThreadState(async state => {
          await state.controller.publishGitArcAcceptance(projectId, threadId, acceptance);
        });
      },
      refreshThreadGitArcState: async (projectId, threadId) => {
        await ports.publishThreadState(async state => {
          await state.controller.refreshGitArcState(projectId, threadId);
        });
      },
      publishAgentContext: async ({ threadId }, text) => {
        const harness = identities.provider(threadId);
        return harness ? await ports.agentContext.publish({ harness, threadId }, text) : "unsupported";
      },
      resolveSubagentPeer: input => ports.subagents().resolveGitArcPeer(input),
      findOwnedSubagentIdentity: input => ports.subagents().findOwnedSubagentIdentity(input),
      resolveStackFamily: input => ports.subagents().resolveGitArcFamily(input),
      observeClaimSnapshot: (snapshot) => ports.stats()?.observeClaimSnapshot(snapshot),
      listCatalogProjects: async () => (await projectCatalog.readCatalog()).data,
      resolveProjectFromCwd: async (cwd, ownerThreadId) => await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Git arc", ownerThreadId }),
      resolveProjectById: async (projectId) => await projectCatalog.resolveProjectById(projectId),
      approveMachineClaims: async (request, signal, invocation) => {
        const harness = identities.provider(request.threadId);
        if (!harness) throw new Error("The thread has no provider to ask for machine claim approval.");
        return await ports.approvals().request({
          ...request, harness, turnId: request.turnId ?? await ports.activeTurn(request.threadId, harness),
        }, signal, invocation);
      },
      transitions,
      writeStamps: ports.writeStamps,
    });
    const resolveGitArcIdentity: GitArcThreadIdentityResolver = async input => await gitArc.resolveThreadIdentity(input);
    this.threadGit = new WorkbenchThreadGitFeature({
      selectionStore: database,
      readTurnAt: async (threadId, until) => (await database.queryHistory(
        HistoryQuerySchema.parse({ action: "turns", threads: [threadId], until, limit: 1 }),
      )).rows[0]?.id ?? null,
      identities,
      resolveProjectFromCwd: async (cwd, ownerThreadId) => await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Thread Git", ownerThreadId }),
      inNestedRoot: async (projectId, folder) => {
        const project = await projectCatalog.resolveProjectById(projectId);
        const nested = await listNestedGitRoots(project.roots, (await projectCatalog.readCatalog()).data);
        return nested.some(root => isPathWithinRoot(folder, root.root));
      },
      transitions,
      integrations: {
        listClaims: async repository => (await new GitArcRegistry(repository, resolveGitArcIdentity).list())
          .map(entry => ({ threadId: entry.threadId, paths: getGitArcLiveClaimPaths(entry), stackTip: entry.stackTip ?? null })),
        waitForClaims: (attempt, signal) => gitArc.waitForClaimChanges(attempt, signal),
      },
      arcTransfers: {
        resolveIdentity: resolveGitArcIdentity,
        refreshThreadGitArcState: async (projectId, threadId) => await ports.publishThreadState(async state => {
          await state.controller.refreshGitArcState(projectId, threadId);
        }),
      },
      // Built below, read at call time.
      mirrors: () => this.mirrors,
      submodules: {
        checkClaims: async (cwd, threadId, paths) => ({ claimedPaths: (await gitArc.checkActiveClaimPaths(cwd, threadId, paths)).claimedPaths ?? [] }),
        rediscover: async rootPath => await projectCatalog.discoverCreatedProject(rootPath),
      },
    });
    const readOwner = async (threadId: string) => {
      const identity = await identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId) });
      if (!identity) return null;
      const entry = await requireThreadState("ownership").getThreadEntry(identity.projectId, identity.threadId);
      return entry ? { id: identity.threadId, projectId: identity.projectId, entry } : null;
    };
    this.workingTree = new WorkbenchWorkingTreeController({
      // A folder's git tab also commits and pushes its commits-mode submodules; patch roots land only as their patch file.
      resolveProject: async projectId => {
        const project = await projectCatalog.resolveProjectById(projectId);
        const submodules = (await listNestedGitRoots(project.roots, []))
          .filter(root => isNestedGitSubmoduleRoot(root) && root.nested.mode === "commits");
        return { roots: [...project.roots, ...submodules] };
      },
      resolveIdentity: resolveGitArcIdentity,
      readOwner,
      transitions,
    });
    const resolveCheckoutRoot = async (projectId: string) => (await projectCatalog.resolveProjectById(projectId)).rootPath;
    const relay = getProcessNetworkRelay();
    const mirrors = this.mirrors = new WorkbenchGitMirrorController({
      projects: async () => (await projectCatalog.readCatalog()).data
        .filter(project => project.kind !== "daemon")
        .map(project => ({ projectId: ProjectIdSchema.parse(project.id), root: project.rootPath })),
      resolveRoot: async projectId => await resolveCheckoutRoot(projectId).catch(() => null),
      transitions,
      resolveIdentity: resolveGitArcIdentity,
      selfDaemonId: () => relay.self()?.daemonId ?? null,
      selfHostname: () => relay.self()?.hostname ?? os.hostname(),
      relay: async (request, signal) => await relay.request({ kind: "gitMirror", request }, signal),
      removeAtPeer: async (caller, peer, signal) => {
        const outcome = await relay.request({
          kind: "execute", targetDaemonId: peer.daemonId,
          caller: { threadId: WorkbenchThreadIdSchema.parse(caller.threadId), title: caller.title.slice(0, 512) },
          call: { kind: "mirrorRemove", projectId: peer.projectId },
        }, signal);
        if (outcome.kind !== "ok") throw new Error(outcome.failure);
      },
      shellKind: () => prepareWorkbenchShellExecution({ command: "exit" }, projectRoot).shell,
      log,
    });
    void mirrors.load();
    this.gitPeer = new WorkbenchGitPeerController({
      resolveRoot: resolveCheckoutRoot, transitions, creation: ports.projectCreation, log, mirrors,
      rediscover: async rootPath => await projectCatalog.discoverCreatedProject(rootPath),
      authorizeArcSender: async (caller, projectId) => NetworkGrant.authorizes(
        await database.readNetworkGrantsForCaller(caller), caller, { kind: "folder", projectId }),
    });
    // The installation updater already fetches the running checkout on its own schedule.
    const branchPositions = new WorkbenchBranchPositionController({
      resolveRoot: resolveCheckoutRoot, backgroundFetchedElsewhere: [projectRoot], log,
      mirrorCounts: async (root, peers) => await mirrors.counts(root, peers),
    });
    this.branchPositions = branchPositions;
    this.gitRuntime = new WorkbenchGitRuntimeController({
      probeGit: async () => await gitProcesses.runText({ args: ["version"], cwd: projectRoot }),
      probeWinget: wingetAvailable,
      runUpgrade: upgradeGitWithWinget,
      log,
    });
    this.gitCheckout = new WorkbenchGitCheckoutController({
      resolveRoot: resolveCheckoutRoot,
      fetchUpstream: async projectId => await branchPositions.fetch(projectId),
      resolveIdentity: resolveGitArcIdentity,
      readOwner,
      transitions,
      discoverProject: async rootPath => await projectCatalog.discoverCreatedProject(rootPath),
      commitThreads: async (projectId, shas) => {
        const owners = [];
        for (const threadId of await database.findThreadGitCommitOwners(ProjectIdSchema.parse(projectId), shas)) {
          const owner = await readOwner(threadId);
          if (owner) owners.push(owner);
        }
        return owners;
      },
    });
  }
}
