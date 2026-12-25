/*
 * Exports:
 * - default WorkbenchThreadFactsFeature: build the thread-owned facts (activatable skills, components, instruction selection, goals, todos,
 *   background questionnaires (cleared when their thread settles), addressed feedback, network history, thread grants, vis sessions, sandboxed runs as a thread and agent context, which opens a fresh session with its
 *   pending compaction handoff),
 *   fan their changes out to runtime observers and thread summaries, reset what a fresh native session was told, and answer which
 *   thread-owned work holds settlement.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { z } from "workbench-shared/schema";
import { type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import type { ThreadRuntime, WorkbenchThreadSettlementHold, WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
import { ThreadNetworkAccess, type NetworkHistoryEntry, type NetworkTarget } from "workbench-shared/workbench/network/network-access";
import { ThreadGrant, type ThreadGrantSubject } from "workbench-shared/workbench/thread/thread-grants";
import { readThreadComponentTree, ThreadCompiledComponentSchema, ThreadCompiledStyleSchema } from "workbench-shared/workbench/thread/thread-component-tree";
import { parseTranscriptAssetAddress } from "workbench-shared/workbench/transcript/transcript-asset-address";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import WatchedProjectSkills from "../lib/workbench/skills/WatchedProjectSkills";
import { DAEMON_PROJECT_ID } from "../lib/daemon-workspace-paths";
import type WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";
import type WorkbenchThreadInstructionPins from "../thread/WorkbenchThreadInstructionPins";
import type WorkbenchServerSettings from "../lib/workbench/settings/WorkbenchServerSettings";
import * as workbenchLibrary from "../lib/workbench-library";
import type { ReloadableNodeBuild, ReloadableNodeLease } from "../runtime/ReloadableNode";
import WorkbenchVisBrowse from "../vis/WorkbenchVisBrowse";
import WorkbenchVisController from "../vis/WorkbenchVisController";
import WorkbenchVisHttpController from "../vis/WorkbenchVisHttpController";
import WorkbenchVisListener from "../vis/WorkbenchVisListener";
import WorkbenchComponentsController from "../skills/WorkbenchComponentsController";
import loadQuickJS from "../skills/load-quickjs";
import { readProjectImageFile } from "../skills/component-images";
import type ThreadToolFileStore from "../thread-files/ThreadToolFileStore";
import { fetchPublicHttps, readBoundedBody } from "../lib/public-https-fetch";
import { requireWorkbenchPowerShellExecutable } from "../runtime/windows-powershell-runtime";
import createThreadSandboxRunner, { type ThreadSandboxRunner } from "../exec/thread-sandbox-runner";
import WorkbenchAgentContextController, {
  type WorkbenchAgentContextHeld, type WorkbenchAgentContextSource,
} from "../agent/WorkbenchAgentContextController";
import WorkbenchAgentSkillCatalogController from "../agent/WorkbenchAgentSkillCatalogController";
import type WorkbenchHarnessController from "../providers/WorkbenchHarnessController";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import WorkbenchThreadAddressedFeedbackController from "../thread/WorkbenchThreadAddressedFeedbackController";
import WorkbenchThreadGoalController from "../thread/WorkbenchThreadGoalController";
import WorkbenchThreadInstructionSelectionController from "../thread/WorkbenchThreadInstructionSelectionController";
import WorkbenchThreadSkillsController from "../thread/WorkbenchThreadSkillsController";
import WorkbenchThreadTodoController from "../thread/WorkbenchThreadTodoController";
import WorkbenchThreadBackgroundQuestionnaireController from "../thread/WorkbenchThreadBackgroundQuestionnaireController";
import { HistoryQueryError, HistoryQuerySchema } from "../database/history/history-query-contract";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";

/** Bounds one component image fetch; kept snapshots and browser image requests have no caller signal. */
const COMPONENT_IMAGE_TIMEOUT_MS = 15_000;

export default class WorkbenchThreadFactsFeature {
  readonly skillCatalog: WorkbenchAgentSkillCatalogController;
  readonly instructionSelection: WorkbenchThreadInstructionSelectionController;
  readonly skills: WorkbenchThreadSkillsController;
  readonly components: WorkbenchComponentsController;
  readonly goals: WorkbenchThreadGoalController;
  readonly todos: WorkbenchThreadTodoController;
  readonly backgroundQuestionnaires: WorkbenchThreadBackgroundQuestionnaireController;
  readonly addressedFeedback: WorkbenchThreadAddressedFeedbackController;
  /**
   * Remote targets the user approved for each thread; changes refresh its networked-daemon summary fact, as does `refresh`
   * when the thread gains a parent on another daemon.
   */
  readonly networkHistory: {
    read(threadId: string): Promise<NetworkHistoryEntry[]>;
    record(threadId: string, target: NetworkTarget): Promise<NetworkHistoryEntry[]>;
    revoke(threadId: string, entryId: string): Promise<NetworkHistoryEntry[]>;
    refresh(threadId: string): Promise<NetworkHistoryEntry[]>;
  };
  /** Standing permissions the user's Always answers gave each thread; changes publish to its runtime so the status row can revoke them. */
  readonly grants: {
    read(threadId: string): Promise<ThreadGrant[]>;
    holds(threadId: string, subject: ThreadGrantSubject): Promise<boolean>;
    record(threadId: string, subject: ThreadGrantSubject): Promise<ThreadGrant[]>;
    revoke(threadId: string, grantId: string): Promise<ThreadGrant[]>;
  };
  readonly vis: WorkbenchVisController;
  /** Serves vis pages to this daemon's headless checks, on an origin that reaches no daemon API. */
  readonly #visListener: WorkbenchVisListener;
  readonly agentContext: WorkbenchAgentContextController;
  /** Runs a command as a thread in its provider's sandbox, outside any turn. */
  readonly runAsThread: ThreadSandboxRunner;
  /** Cancels this generation's vis browser calls when the core node is disposed. */
  readonly #visBrowseLifetime = new AbortController();
  readonly #stops: Array<() => void> = [];
  readonly #lookup: WorkbenchCoreThreadLookup;
  readonly #lease: ReloadableNodeLease;

  constructor(ports: {
    context: Pick<DaemonProcessContext, "dataRootPath" | "localDaemonOrigin">;
    database: DaemonDatabaseRegistration;
    lookup: WorkbenchCoreThreadLookup;
    projectCatalog: WorkbenchProjectCatalogController;
    settings: WorkbenchServerSettings;
    run: ReloadableNodeBuild<DaemonRuntimeObjects>["run"];
    lease: ReloadableNodeLease;
    /** Built after this feature, read at call time. */
    providers: () => WorkbenchProviderDispatcher;
    keptResults: () => Pick<ThreadToolFileStore, "readKept">;
    /** Notices of MCP event subscriptions the user removed; built after this feature, hence lazy. */
    eventRemovals: () => WorkbenchAgentContextSource | null;
    harnesses: () => WorkbenchHarnessController;
    /** Builds (and pins) the skill bodies this feature delivers. */
    threadInstructions: Pick<WorkbenchThreadInstructionBuilder, "skills">;
    /** The skill list each thread's prefix froze, and what its agent was told since. */
    instructionPins: Pick<WorkbenchThreadInstructionPins, "readSkills" | "noteSkills" | "startFreshContext">;
    publishRuntime(threadId: string, change: Partial<ThreadRuntime>): void;
    setSummaryFacts(threadId: string, facts: ThreadSummaryFacts): void;
    /** Agent context publishes the previous generation still held for their threads' next input. */
    heldAgentContext?: WorkbenchAgentContextHeld;
  }) {
    const { context, database, lookup, projectCatalog, run, lease, providers } = ports;
    this.#lookup = lookup;
    this.#lease = lease;
    const projectSkills = new WatchedProjectSkills();
    this.#stops.push(() => projectSkills.dispose());
    const listProjectSkills = (root: string) => projectSkills.read(root);
    this.skillCatalog = new WorkbenchAgentSkillCatalogController(
      (projectId) => projectCatalog.resolveProjectById(projectId),
      (provider, sections) => providers().get(ports.harnesses().resolveHarness(provider)).configuration.guidance.contains(sections),
      { listProjectSkills },
    );
    this.instructionSelection = new WorkbenchThreadInstructionSelectionController({
      store: command => database.executeThreadInstructionSelection(command),
      readThreadKind: async threadId => {
        const entry = await lookup.entry(threadId);
        if (!entry) return null;
        // A forwarded subagent works with the user, under the user's workflow.
        if (entry.entryKind === "subagent") return entry.forwarded ? "thread" : "subagent";
        return (await lookup.identity(threadId))?.projectId === DAEMON_PROJECT_ID ? "daemon" : "thread";
      },
      readSkills: threadId => this.readThreadSkills(threadId),
      recordSkillActivations: (threadId, paths) => skills.recordActivations(threadId, paths, "user"),
      now: Date.now,
      log: logProcess,
    });
    const target = async (threadId: string) => {
      const identity = await lookup.identity(threadId);
      const harness = installedProviderKeys.find(key => key === identity?.bindings[0]?.harness);
      return identity && harness ? { identity, harness } : null;
    };
    const skills = this.skills = new WorkbenchThreadSkillsController({
      store: command => database.executeThreadSkills(command),
      target: async threadId => {
        const resolved = await target(threadId);
        return resolved ? { harness: resolved.harness, threadId: resolved.identity.threadId } : null;
      },
      resolve: async (thread, paths) => {
        const resolved = await target(thread.threadId);
        if (!resolved) return [];
        const owner = await projectCatalog.resolveProjectById(resolved.identity.projectId);
        return workbenchLibrary.resolveWorkbenchActivatedSkills(await listProjectSkills(owner.rootPath), paths);
      },
      buildCatalog: async (thread, paths) => {
        const resolved = await target(thread.threadId);
        if (!resolved) return null;
        const owner = await projectCatalog.resolveProjectById(resolved.identity.projectId);
        const profile = await lookup.requireThreadState().controller.readComposerProfileTarget({
          kind: "thread", projectId: owner.id, threadId: resolved.identity.threadId,
        });
        return await ports.threadInstructions.skills({
          harness: thread.harness, model: profile?.settings.model ?? null, threadId: resolved.identity.threadId,
          projectId: owner.id, cwd: owner.rootPath,
        }, paths);
      },
      publish: (thread, text) => agentContext.offer(thread, text),
      broadcast: (thread, active) => ports.publishRuntime(thread.threadId, { skills: [...active] }),
      readSkillList: thread => ports.instructionPins.readSkills(thread.threadId),
      listSkills: async thread => {
        const resolved = await target(thread.threadId);
        if (!resolved) return [];
        const owner = await projectCatalog.resolveProjectById(resolved.identity.projectId);
        return await workbenchLibrary.listWorkbenchSkillCatalog(await listProjectSkills(owner.rootPath));
      },
      noteSkills: (thread, entries) => ports.instructionPins.noteSkills(thread.threadId, entries),
      refreezeSkills: thread => ports.instructionPins.startFreshContext(thread.threadId),
      log: logProcess,
    });
    const goals = this.goals = new WorkbenchThreadGoalController({
      store: command => database.executeThreadGoals(command),
      target: async threadId => {
        const resolved = await target(threadId);
        return resolved ? { harness: resolved.harness, threadId: resolved.identity.threadId } : null;
      },
      publish: (thread, text) => agentContext.offer(thread, text),
      changed: (threadId, goal) => ports.publishRuntime(threadId, { goal }),
      log: logProcess,
    });
    const resolveCanonicalThread = async (threadId: string) => (await lookup.identity(threadId))?.threadId ?? null;
    this.todos = new WorkbenchThreadTodoController({
      store: command => database.executeThreadTodos(command),
      resolve: resolveCanonicalThread,
      changed: (threadId, todos) => {
        ports.setSummaryFacts(threadId, { requiredTodoCount: todos.filter(({ required }) => required).length });
        ports.publishRuntime(threadId, { todos });
      },
    });
    const backgroundQuestionnaires = this.backgroundQuestionnaires = new WorkbenchThreadBackgroundQuestionnaireController({
      store: command => database.executeThreadBackgroundQuestionnaires(command),
      thread: async threadId => {
        const identity = await lookup.identity(threadId);
        return identity ? { threadId: identity.threadId, entry: await lookup.entry(identity.threadId) } : null;
      },
      readNarrativeRecord: async (threadId, query) => {
        // Recall prints refs as `ref:<id>`; agents may paste either form.
        const ref = "ref" in query ? query.ref.replace(/^ref:/u, "") : null;
        const page = await database.queryHistory(HistoryQuerySchema.parse({
          action: "read", view: "narrative", threads: [threadId],
          ...("ref" in query ? { around: ref, context: 0 } : { kinds: query.latestOf, limit: 1 }),
        })).catch((error: unknown) => {
          if (ref && HistoryQueryError.is(error)) return null;
          throw error;
        });
        const record = ref ? page?.records.find(entry => entry.ref === ref) : page?.records.at(-1);
        return record ? { itemId: record.itemId, kind: record.kind } : null;
      },
      changed: (threadId, questionnaires) => {
        ports.setSummaryFacts(threadId, { backgroundQuestionnaireCount: questionnaires.filter(({ waiting }) => !waiting).length });
        ports.publishRuntime(threadId, { backgroundQuestionnaires: questionnaires });
      },
    });
    const visBrowseLifetime = this.#visBrowseLifetime;
    const workbenchRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const componentScript = path.join(workbenchRoot, "scripts", "skill-component-build.mts");
    const componentScratch = path.join(context.dataRootPath, "daemon", "components");
    const runAsThread = this.runAsThread = createThreadSandboxRunner({
      target: async threadId => {
        const resolved = await target(threadId);
        return resolved ? { threadId: resolved.identity.threadId, harness: resolved.harness } : null;
      },
      providers,
    });
    const executeComponent = async (threadId: string, args: string[], signal?: AbortSignal) => {
      const resolved = await target(threadId);
      if (!resolved) throw new Error("This thread has no installed provider for components.");
      const owner = await projectCatalog.resolveProjectById(resolved.identity.projectId);
      const cancellation = signal ? AbortSignal.any([visBrowseLifetime.signal, signal]) : visBrowseLifetime.signal;
      const output = await this.vis.runComponentCommand(
        { threadId: resolved.identity.threadId, cwd: owner.rootPath },
        [process.execPath, "--disable-warning=ExperimentalWarning", "--import", "tsx", componentScript, ...args],
        path.join(workbenchRoot, "daemon"), cancellation,
      );
      try { return JSON.parse(output) as unknown; }
      catch { throw new Error("Component command returned invalid output."); }
    };
    const withComponentInput = async <Result>(value: object, runInput: (file: string) => Promise<Result>) => {
      await mkdir(componentScratch, { recursive: true });
      const file = path.join(componentScratch, `${randomUUID()}.json`);
      try {
        await writeFile(file, JSON.stringify(value), "utf8");
        return await runInput(file);
      } finally {
        await rm(file, { force: true });
      }
    };
    this.components = new WorkbenchComponentsController({
      skills: async threadId => {
        const resolved = await target(threadId);
        if (!resolved) return [];
        const owner = await projectCatalog.resolveProjectById(resolved.identity.projectId);
        const active = await skills.read(resolved.identity.threadId);
        return await workbenchLibrary.listActivatedSkillDefinitions(
          await listProjectSkills(owner.rootPath), active.map(skill => skill.path),
        );
      },
      compileComponents: async (components, root, threadId) => await withComponentInput({ components, root }, async file => {
        const parsed = conformToZodSchema(ThreadCompiledComponentSchema, await executeComponent(threadId, ["components", file]));
        if (!parsed.success || parsed.repairedPaths.length || parsed.discardedPaths.length) throw new Error("Component compiler returned invalid output.");
        return parsed.data;
      }),
      compileStyles: async (files, threadId, root) => await withComponentInput({ files, root }, async file => {
        const parsed = conformToZodSchema(ThreadCompiledStyleSchema, await executeComponent(threadId, ["styles", file]));
        if (!parsed.success || parsed.repairedPaths.length || parsed.discardedPaths.length) throw new Error("Component styles compiler returned invalid output.");
        return parsed.data;
      }),
      compileMatchers: async (files, root, threadId) => await withComponentInput({ files, root }, async file => {
        const parsed = ThreadCompiledComponentSchema.safeParse(await executeComponent(threadId, ["matchers", file]));
        if (!parsed.success) throw new Error("MCP matcher compiler returned invalid output.");
        return parsed.data;
      }),
      render: async (input, threadId, signal) => await withComponentInput(input, async file =>
        readThreadComponentTree(await executeComponent(threadId, ["render", file], signal), { imageSources: true })),
      results: async (threadId, names) => {
        const resolved = await target(threadId);
        if (!resolved) return {};
        const store = ports.keptResults();
        const entries = await Promise.all(names.map(async name => [name, await store.readKept(resolved.identity.threadId, name)] as const));
        return Object.fromEntries(entries.filter(([, value]) => value !== null));
      },
      fetchImage: async (url, maxBytes, signal) => {
        const bounded = AbortSignal.any([AbortSignal.timeout(COMPONENT_IMAGE_TIMEOUT_MS), ...signal ? [signal] : []]);
        const { response } = await fetchPublicHttps(url, bounded);
        return await readBoundedBody(response, maxBytes);
      },
      readImageFile: async (threadId, source, maxBytes) => {
        const resolved = await target(threadId);
        if (!resolved) throw new Error("Component images need a known thread.");
        return await readProjectImageFile(await projectCatalog.resolveProjectById(resolved.identity.projectId), source, maxBytes);
      },
      preview: async (result, threadId, signal) => await withComponentInput(result, async file => {
        const parsed = conformToZodSchema(z.string().max(6 * 1024 * 1024), await executeComponent(threadId, ["preview", file], signal));
        if (!parsed.success || parsed.repairedPaths.length || parsed.discardedPaths.length) throw new Error("Component preview returned invalid output.");
        return parsed.data;
      }),
      quickjs: loadQuickJS,
      readKept: (threadId, target) => target.kind === "message"
        ? database.readTranscriptComponent({ threadId, itemId: target.itemId, markup: target.markup })
        : database.readTranscriptCallComponent({ threadId, itemId: target.itemId, skillPath: target.skillPath, component: target.component }),
      writeKept: (threadId, target, tree) => target.kind === "message"
        ? database.writeTranscriptComponent({ threadId, itemId: target.itemId, markup: target.markup }, tree)
        : database.writeTranscriptCallComponent({ threadId, itemId: target.itemId, skillPath: target.skillPath, component: target.component }, tree),
    });
    const visPages = new WorkbenchVisHttpController({ serve: (sessionId, variant) => this.vis.serve(sessionId, variant) });
    this.#visListener = new WorkbenchVisListener((request, response) => visPages.handleHttpRequest(request, response), logProcess);
    void this.#visListener.start().catch(error => logProcess({ source: "VIS", subject: "listener start", status: "failed", error }));
    this.vis = new WorkbenchVisController({
      store: command => database.executeThreadVis(command),
      componentPreview: (threadId, markup, signal) => this.components.previewMarkup(threadId, markup, signal),
      matcherTest: (threadId, subject, signal) => this.components.testMatcher(threadId, subject, signal),
      resolveRoot: async session => {
        try {
          return (await projectCatalog.resolveAgentEndpointProjectFromCwd(session.cwd, { endpointName: "Vis session", ownerThreadId: session.threadId })).root.rootPath;
        } catch {
          // Expected when the project left the catalogue; its session simply stops being live here.
          return null;
        }
      },
      // Project vis commands run as the session's thread, in its sandbox, with nothing writable and no network.
      runCommand: session => async ({ command, cwd }, signal) => await runAsThread(session, { command, cwd }, signal),
      scratchDirectory: path.join(context.dataRootPath, "daemon", "vis"),
      powerShellExecutable: () => requireWorkbenchPowerShellExecutable(context.dataRootPath),
      // This file lives at daemon/server/core in the Workbench checkout the kit vis context builds from.
      workbenchRoot,
      browse: new WorkbenchVisBrowse({
        directory: path.join(context.dataRootPath, "daemon", "vis", "browse"),
        // Browse is its own reload node; these run as the session's thread through its agent entry points.
        port: {
          execute: (request, signal) => run("browseExecution", execution => execution.executeBrowseRequest(
            Buffer.from(JSON.stringify(request)), signal ? AbortSignal.any([visBrowseLifetime.signal, signal]) : visBrowseLifetime.signal,
          ), "Vis browser"),
          stop: async request => {
            const response = await run("browseExecution", execution => execution.executeSessionRequest({
              body: Buffer.from(JSON.stringify({ action: "stop", ...request })), method: "POST", url: "/",
            }, new AbortController().signal), "Vis browser stop");
            await WorkbenchVisBrowse.checkStopResponse(response);
          },
        },
        visOrigin: () => this.#visListener.origin(),
        files: {
          scratchFolder: threadId => run("threadScratch", scratch => scratch.ensure(threadId), "Scratch folder"),
          readImage: async (threadId, assetUrl) => {
            const address = parseTranscriptAssetAddress(assetUrl);
            if (!address || address.surface !== "api") return null;
            return (await database.readTranscriptAsset({ threadId: address.threadId, assetName: address.assetName, ownerThreadId: threadId }))?.bytes ?? null;
          },
        },
        log: logProcess,
      }),
      log: logProcess,
    });
    this.addressedFeedback = new WorkbenchThreadAddressedFeedbackController({
      store: command => database.executeThreadAddressedFeedback(command),
      resolve: resolveCanonicalThread,
      changed: (threadId, addressedFeedback) => {
        ports.setSummaryFacts(threadId, { addressedFeedbackCount: addressedFeedback.length });
        ports.publishRuntime(threadId, { addressedFeedback });
      },
    });
    const historyChanged = async (threadId: string, history: NetworkHistoryEntry[]) => {
      const entry = await lookup.entry(threadId);
      const parentDaemonId = entry?.entryKind === "subagent" ? entry.parentDaemonId ?? null : null;
      ports.setSummaryFacts(threadId, { networkDaemonIds: ThreadNetworkAccess.daemonIds(history, parentDaemonId) });
      ports.publishRuntime(threadId, { networkHistory: history });
      return history;
    };
    const readHistory = async (threadId: string) => await database.executeThreadNetworkHistory({ kind: "read", threadId });
    this.networkHistory = {
      read: readHistory,
      refresh: async threadId => await historyChanged(threadId, await readHistory(threadId)),
      record: async (threadId, target) => await historyChanged(threadId, await database.executeThreadNetworkHistory({
        kind: "record", threadId, id: randomUUID(), approvedAt: Date.now(), target,
      })),
      revoke: async (threadId, entryId) => await historyChanged(threadId, await database.executeThreadNetworkHistory({
        kind: "revoke", threadId, entryId, revokedAt: Date.now(),
      })),
    };
    const grantsChanged = (threadId: string, grants: ThreadGrant[]) => {
      ports.publishRuntime(threadId, { grants });
      return grants;
    };
    this.grants = {
      read: async threadId => await database.executeThreadGrants({ kind: "read", threadId }),
      holds: async (threadId, subject) => ThreadGrant.holds(await database.executeThreadGrants({ kind: "read", threadId }), subject),
      record: async (threadId, subject) => grantsChanged(threadId, await database.executeThreadGrants({
        kind: "record", threadId, id: randomUUID(), grantedAt: Date.now(), subject,
      })),
      revoke: async (threadId, grantId) => grantsChanged(threadId, await database.executeThreadGrants({
        kind: "revoke", threadId, grantId, revokedAt: Date.now(),
      })),
    };
    // A compaction's handoff opens the fresh session it moved the thread to, right after the skills and goal it re-sends.
    const compactionHandoff: WorkbenchAgentContextSource = {
      id: "compaction-handoff",
      collect: async thread => {
        const pending = await database.readPendingCompactionHandoff(thread.threadId);
        return pending ? [{
          text: pending.text,
          admitted: async () => { await database.markCompactionHandoffDelivered(thread.threadId, pending.itemId, Date.now()); },
        }] : [];
      },
    };
    const eventRemovals: WorkbenchAgentContextSource = {
      id: "mcp-event-removals",
      collect: async (thread, trigger, signal) => await ports.eventRemovals()?.collect(thread, trigger, signal) ?? [],
    };
    const agentContext: WorkbenchAgentContextController = this.agentContext = new WorkbenchAgentContextController({
      sources: [skills.contextSource, goals.contextSource, compactionHandoff, backgroundQuestionnaires.contextSource, eventRemovals],
      inject: async (thread, text, signal) => {
        if (!lease.isCurrent()) throw new Error("Agent context generation has retired.");
        return await providers().get(thread.harness).context?.inject({ threadId: thread.threadId, text }, signal) ?? "unsupported";
      },
      log: logProcess,
      held: ports.heldAgentContext,
    });
  }

  /**
   * Compaction moved the thread to a fresh native session: its next admission re-sends skills, goal and open background
   * questionnaires, and nothing was revealed to it.
   */
  async observeFreshSession(threadId: string) {
    if (!this.#lease.isCurrent()) return;
    await this.skills.observeCompaction(threadId);
    if (this.#lease.isCurrent()) await this.goals.observeCompaction(threadId);
    if (this.#lease.isCurrent()) await this.backgroundQuestionnaires.observeCompaction(threadId);
  }

  /** Settling a thread drops its background questionnaires; a stop or interruption keeps them for the resumed agent. */
  clearBackgroundQuestionnairesOnSettle(subscribe: (listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void) => () => void) {
    this.#stops.push(subscribe((_projectId, entry) => {
      if (!this.#lease.isCurrent() || entry.entryKind === "draft" || !entry.lifecycle.settled) return;
      void this.backgroundQuestionnaires.clear(entry.threadId).catch(error => logProcess({
        source: "THREAD", subject: `${entry.threadId} background questionnaire clear`, status: "failed", error,
      }));
    }));
  }

  /** The skills a thread's messages can activate: its project's catalog, as the composer reads it. */
  async readThreadSkills(threadId: string) {
    const identity = await this.#lookup.identity(threadId);
    return identity ? await this.skillCatalog.readActivatableSkills(identity.projectId) : [];
  }

  recordUserSkillActivations(threadId: string, paths: readonly string[]) {
    return this.skills.recordActivations(threadId, paths, "user");
  }

  /** Required todos and unresolved addressed feedback keep a thread from settling, exactly like live claims. */
  async settlementHold(threadId: WorkbenchThreadId): Promise<WorkbenchThreadSettlementHold | null> {
    if ((await this.todos.read(threadId)).some(({ required }) => required)) return "requiredTodos";
    return await this.addressedFeedback.holdsSettlement(threadId) ? "addressedFeedback" : null;
  }

  /** A settled thread's live vis sessions end with a final snapshot, so no live card outlives its thread. */
  endVisOnSettlement(subscribe: (listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void) => () => void) {
    this.#stops.push(subscribe((_projectId, entry) => {
      if (this.#lease.isCurrent() && entry.entryKind !== "draft" && entry.lifecycle.settled) void this.vis.endThread(entry.threadId);
    }));
  }

  stopObserving() {
    for (const stop of this.#stops.splice(0)) stop();
  }

  disposeVis() {
    this.vis.dispose();
    this.#visBrowseLifetime.abort(new Error("Vis browser calls are reloading."));
    void this.#visListener.close().catch(error => logProcess({ source: "VIS", subject: "listener close", status: "failed", error }));
  }
}
