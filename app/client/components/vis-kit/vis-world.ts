/*
 * Exports:
 * - VisWorldInput/VisWorldDaemon/VisWorldThread: a declarative fake workspace for vis mockups: devices (the first is this
 *   tab's, each with its Git, checkout version and capability rows), projects with folders per device (named and
 *   listed by the app server's own logical-project projection),
 *   git facts, file contents with their committed versions (the working tree's changes and diffs), sidebar threads (whose
 *   ages order their folders' recent launches; any status, settled, archived, snoozed, event-listening, with claims, todos, plan overlaps with other
 *   threads, a questionnaire the agent waits on and live runtime facts), unsent drafts, saved section and cross-project home
 *   sidebar folders, and stats sections; threads may carry their agent's name, and subagents (forwarded ones listed under
 *   their parent's row) read through thread summaries.
 * - VisWorldDraft: one unsent new-thread draft.
 * - VisWorldPayload: one observation payload as the app server would publish it, minus its subscription envelope.
 * - default VisWorld: resolve an input into stable ids, answer workspace queries, daemon commands, thread actions,
 *   layout edits, the away toggle, git ref changes and reloads with schema-shaped payloads, change threads, folder git facts, device reload
 *   dirt, connections and pairing as agents and devices would, and name folders and daemons for the vis
 *   file. Wrap real components in VisProviders to feed them.
 */
import type { WorkbenchLogicalThreadRow, WorkbenchThreadListing } from "workbench-shared/types";
import {
  projectLogicalProjects, projectPresentationDraftRow, projectWorkbenchThreadMembership,
} from "workbench-shared/workbench/project/workbench-project-projection";
import { presentationProjectLabel } from "workbench-shared/workbench/project/project-match-key";
import { getWorkbenchHomeThreadKey } from "workbench-shared/workbench/thread/home-thread-display-order";
import type { WorkspaceHomeFolderIntent, WorkspaceLayoutRequest } from "workbench-shared/workbench/workspace/workspace-commands";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type { WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { resolveSidebarIntent, type SidebarThreadAction } from "../../workbench/thread/sidebar-intents";
import { SidebarPlacement } from "../../workbench/thread/sidebar-placement-edits";
import { lineDiff, wholeFilePatch } from "../../workbench/file/line-diff";
import { createEmptyWorkbenchClientStateRows } from "workbench-shared/state/workbench-client-state";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { GitPeerStatus } from "workbench-shared/workbench/git/git-peer-contracts";
import type { GitRuntimeStatus } from "workbench-shared/workbench/git/git-runtime";
import { THREAD_AUTO_COMPACT_DEFAULTS } from "workbench-shared/workbench/settings/thread-auto-compact";
import { THREAD_AUTO_RESUME_DEFAULTS } from "workbench-shared/workbench/settings/thread-auto-resume";
import {
  DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema, ProjectIdentityKeySchema, ThreadDisplayKeySchema, WorkbenchThreadIdSchema,
  type DaemonId, type LogicalProjectId, type ProjectId,
} from "workbench-shared/workbench/identity";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { WorkbenchProjectOption } from "workbench-shared/types";
import type { WorkbenchStatsSection, WorkbenchStatsSectionData } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type {
  WorkspaceDaemonFact, WorkspaceObservation, WorkspaceProjects, WorkspaceQuery,
} from "workbench-shared/workbench/workspace/workspace-observation";
import { IDLE_DEVICE_RELOAD_OPERATION, type DeviceReloadOperation } from "workbench-shared/reload/device-reload-operation";
import { getProjectQualifiedThreadDisplayKey, getThreadDisplayThreadKey } from "workbench-shared/workbench/thread/thread-display-layout";
import { WorkbenchThreadSidebarThreadRowSchema, type WorkbenchThreadSidebarThreadRow } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { WorkbenchProjectThreadSummaryEntrySchema, type ThreadRuntime } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchUserInputRequest } from "workbench-shared/types";

export interface VisWorldInput {
  /** `roots` are its project discovery folders; `dirs` are extra plain folders the folder picker lists. */
  /** The first is the device this tab runs on. */
  daemons: VisWorldDaemon[];
  /** Named as the app names them: by origin, else by first folder. */
  projects: Array<{
    /** Network origin; omitted projects key by their first folder's path, like origin-less repositories. */
    origin?: string;
    folders: Array<{
      daemon: string;
      path: string;
      /** Null while HEAD is detached. */
      branch?: string | null;
      branches?: string[];
      upstream?: { name: string; ahead: number; behind: number } | null;
      /** Newest first. */
      commits?: Array<{ subject: string; author?: string; hoursAgo?: number; unpushed?: boolean; unsent?: boolean }>;
      stashes?: string[];
      unclaimed?: number;
      /**
       * File contents by project-relative path; `head` is the committed version the git view diffs against, null when new,
       * and the same content when omitted; `sealed` is the version as the thread's last sealed stack layer left it, which
       * file views show their changes since (HEAD when omitted). Changed files are the working tree's unclaimed changes.
       */
      files?: Record<string, { content: string; head?: string | null; sealed?: string | null }>;
    }>;
  }>;
  /** Commits each folder has that another same-project folder lacks, by `daemon:path` keys. */
  sync?: Array<{ from: string; to: string; ahead: number; behind?: number }>;
  /** Top-level sidebar threads, in the folder named by its `daemon:path` key; `id` is a UUID. */
  threads?: VisWorldThread[];
  /** Folders holding threads or drafts of any project by id, each member staying in its own section. */
  homeFolders?: Array<{ id: string; title: string; threads: string[] }>;
  /** Unsent new-thread drafts in the folder named by its `daemon:path` key; `id` is a UUID. */
  drafts?: VisWorldDraft[];
  /** The answer to each stats section, whatever its scope, range or filters. */
  stats?: { [Section in WorkbenchStatsSection]?: WorkbenchStatsSectionData<Section> };
  /** The user starts marked away. */
  userAway?: boolean;
}

export interface VisWorldDaemon {
  id: string; hostname?: string; roots?: string[]; dirs?: string[];
  /** Shorthand for `connection: "sleeping"`. */
  asleep?: boolean;
  /** How the app reaches that device; current unless asleep. */
  connection?: WorkspaceDaemonFact["connection"];
  /**
   * Scopes waiting for a reload on that device, as `area:name` (optionally `/sub`, nesting under `area:name`); `restarts`
   * makes reloading it restart a process, `migrates` names a store it migrates.
   */
  reloadScopes?: Array<string | { scope: string; restarts?: boolean; migrates?: string }>;
  /** Commits that device could pull: clean, conflicting, or failed last time; `install` when dependencies changed. Null `version`/`head` hide the version like an older daemon. */
  update?: { behind: number; state?: "available" | "conflict"; failed?: boolean; install?: boolean; version?: number | null; head?: string | null } | null;
  /** That machine's Git; ready on the current version when omitted. Its upgrade command starts `upgrading`. */
  git?: GitRuntimeStatus;
  /** Its capability rows: an elevated Windows sandbox and virtual repositories ready, or not offered there. */
  platform?: "windows" | "linux";
}

type VisReloadScope = NonNullable<VisWorldDaemon["reloadScopes"]>[number];

const scopeName = (scope: VisReloadScope) => typeof scope === "string" ? scope : scope.scope;

/** A dirt scope as a daemon reports it; reloading `area:name` also reloads every `area:name/...` beside it. */
function dirtScope(scope: VisReloadScope, beside: readonly VisReloadScope[] = []) {
  const { scope: name, restarts = false, migrates } = typeof scope === "string" ? { scope } : scope;
  return {
    scope: name, description: `${name} changed`, destructive: restarts,
    dependantScopes: beside.map(scopeName).filter(other => other.startsWith(`${name}/`)),
    ...migrates ? { migration: { label: migrates, from: 1, to: 2 } } : {},
  };
}

export interface VisWorldThread {
  folder: string;
  id: string;
  title: string;
  /** The agent's own name; unnamed when omitted. A subagent's name comes from its parent. */
  name?: string;
  /** Makes it a subagent of this thread id: never listed itself, it shows in its parent's tabs. */
  parent?: string;
  /** A subagent the user or its parent forwarded: listed under its parent's sidebar row. */
  forwarded?: boolean;
  status?: "working" | "needsAttention" | "completed" | "stopped";
  settled?: boolean;
  archived?: boolean;
  minutesAgo?: number;
  pinned?: boolean;
  snoozed?: boolean;
  claimedPaths?: string[];
  requiredTodos?: number;
  /** Holds MCP event subscriptions; reads as waiting for events unless working. */
  listening?: boolean;
  /** Its plan's files that other threads claim (`active`) or plan to claim, by thread id. */
  overlaps?: Array<{ thread: string; paths: string[]; planned?: boolean }>;
  /** The questionnaire or approval the agent waits on, as its open thread observes it. */
  pendingQuestionnaire?: WorkbenchUserInputRequest;
  /** Live facts its open thread observes beside the entry, such as background questionnaires. */
  runtime?: ThreadRuntime;
  /** Git arc proposals its cards load by id; committed ones carry the commit they landed as. */
  proposals?: Array<{
    proposalId: string; title: string; description?: string; status: "proposed" | "committed" | "rescinded"; committedSha?: string;
    changes?: Array<{ path: string; kind: "add" | "update" | "delete"; additions: number; deletions: number }>;
  }>;
}

export interface VisWorldDraft {
  folder: string;
  id: string;
  prompt: string;
  title?: string;
  minutesAgo?: number;
  pinned?: boolean;
  snoozed?: boolean;
}

type VisThread = { folder: Folder; row: WorkbenchThreadSidebarThreadRow; key: string; requiredTodos: number };
type VisDraft = { folder: Folder; draft: PresentationSnapshot["drafts"][number]; key: string };

export type VisWorldPayload = {
  [Kind in WorkspaceObservation["kind"]]: Omit<Extract<WorkspaceObservation, { kind: Kind }>, "subscriptionId" | "generation" | "revision">;
}[WorkspaceObservation["kind"]];

interface Daemon { id: DaemonId; name: string; hostname: string; input: VisWorldDaemon }

interface Folder {
  key: string;
  daemon: Daemon;
  projectId: ProjectId;
  logicalProjectId: LogicalProjectId;
  identityKey: string;
  option: WorkbenchProjectOption;
  input: VisWorldInput["projects"][number]["folders"][number];
}

const NOW = Date.UTC(2026, 10, 8, 12);
const HOUR = 3_600_000;

function uuid(namespace: number, index: number) {
  return `00000000-0000-4000-8${namespace.toString(16).padStart(3, "0")}-${index.toString(16).padStart(12, "0")}`;
}

/** A stable fake object id, so the same world always shows the same shas. */
function sha(seed: string) {
  let hash = 0x811c9dc5;
  let out = "";
  for (let round = 0; out.length < 40; round++) {
    for (const char of `${seed}#${round}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
    out += hash.toString(16).padStart(8, "0");
  }
  return out.slice(0, 40);
}

/** What a file view shows its changes since: the thread's last sealed version, else HEAD, else (unchanged) the file itself. */
function comparisonBase(file: { content: string; head?: string | null; sealed?: string | null }) {
  if (file.sealed !== undefined) return file.sealed;
  return file.head === undefined ? file.content : file.head;
}

function lineCounts(before: string | null, after: string) {
  const { rows } = lineDiff(before ?? "", after);
  return { additions: rows.filter(([mark]) => mark === "+").length, deletions: rows.filter(([mark]) => mark === "-").length };
}

const slug = (value: string) => value.replace(/[^a-z0-9]+/giu, "-").replace(/^-|-$/gu, "").toLowerCase() || "folder";
const leaf = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

const LIFECYCLES = {
  working: { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } },
  needsAttention: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
  completed: { kind: "completed", reason: "userCompleted", settled: false },
  stopped: { kind: "stopped", reason: "userMarkedStopped", settled: false },
} as const;

/** Where a status leaves a thread that was settled: only finished work stays settled. */
function lifecycleFor(status: NonNullable<VisWorldThread["status"]>, settled: boolean) {
  const lifecycle = LIFECYCLES[status];
  return settled && (status === "completed" || status === "stopped") ? { ...lifecycle, settled: true } : lifecycle;
}

export default class VisWorld {
  readonly folders: readonly Folder[];
  private daemons: Daemon[];
  private addedDaemons = 0;
  private operation: DeviceReloadOperation = IDLE_DEVICE_RELOAD_OPERATION;
  private userAway: boolean;
  private threads: VisThread[];
  private drafts: VisDraft[];
  private placement: WorkspaceThreadPlacement;
  private homeFolders: NonNullable<PresentationSnapshot["homeFolders"]> = [];
  private readonly listeners = new Set<() => void>();
  /** How long the fake app server takes to answer and publish a sidebar change. */
  latencyMs = 0;

  constructor(readonly input: VisWorldInput) {
    this.userAway = input.userAway ?? false;
    this.daemons =input.daemons.map(daemon => this.visDaemon(daemon));
    this.folders = input.projects.flatMap((project, projectIndex) => {
      const firstPath = project.folders[0]?.path;
      if (!firstPath) return [];
      const logicalProjectId = LogicalProjectIdSchema.parse(uuid(2, projectIndex + 1));
      const identityKey = ProjectIdentityKeySchema.parse(project.origin
        ? `remote://${project.origin.replace(/^[a-z]+:\/\//u, "").replace(/\.git$/u, "")}`
        : `local://${firstPath}`);
      return project.folders.map(folder => {
        const daemon = this.daemons.find(item => item.name === folder.daemon);
        if (!daemon) throw new Error(`Vis world folder ${folder.path} names unknown daemon ${folder.daemon}.`);
        const projectId = ProjectIdSchema.parse(`vis-${daemon.name}-${slug(folder.path)}`);
        const name = leaf(folder.path);
        return {
          key: `${folder.daemon}:${folder.path}`, daemon, projectId, logicalProjectId, identityKey, input: folder,
          option: {
            id: projectId, kind: "git", name, rootPath: folder.path, relativePath: name, lastCommitTimeMs: NOW - HOUR,
            roots: [{ id: "root", isPrimary: true, name, rootPath: folder.path, relativePath: "" }],
          } satisfies WorkbenchProjectOption,
        };
      });
    });
    this.threads = (input.threads ?? []).map(thread => this.visThread(thread));
    this.drafts = (input.drafts ?? []).map(draft => this.visDraft(draft));
    for (const folder of input.homeFolders ?? []) {
      const [first, ...rest] = folder.threads.map(id => this.memberKey(id)).filter((key): key is string => Boolean(key));
      if (!first || !rest.length) continue;
      this.editHomeFolders({ kind: "group", folderId: folder.id, targetKey: first, sourceKey: rest[0]!, title: folder.title });
      for (const key of rest.slice(1)) this.editHomeFolders({ kind: "join", folderId: folder.id, sourceKey: key });
    }
    this.placement = this.projected().placement;
  }

  /** Hear every change the world makes, so the fake app server republishes what it observes. */
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Change a thread as its agent or another device would; the change is not the viewer's. */
  updateThread(id: string, patch: Partial<Omit<VisWorldThread, "id">>) {
    const index = this.threads.findIndex(thread => thread.row.threadId === id);
    const current = this.input.threads?.find(thread => thread.id === id);
    if (index < 0 || !current) return;
    Object.assign(current, patch);
    this.threads[index] = this.visThread(current);
    // A forwarded child's attention keeps its parent out of the Working section, so the parent's row changes with it.
    const parentIndex = current.parent ? this.threads.findIndex(thread => thread.row.threadId === current.parent) : -1;
    const parentInput = current.parent ? this.input.threads?.find(thread => thread.id === current.parent) : undefined;
    if (parentIndex >= 0 && parentInput) this.threads[parentIndex] = this.visThread(parentInput);
    this.reconcile(current.parent ? parentIndex >= 0 ? [this.threads[parentIndex]!.key] : [] : [this.threads[index].key]);
  }

  /** A thread's subagents' rows, for mounting its agent tabs. */
  subagentRows(parent: string) {
    return this.threads.flatMap(thread => thread.row.entryKind === "subagent" && thread.row.parentThreadId === parent ? [thread.row] : []);
  }

  /** Change a folder's git facts, as work on that device would. */
  updateFolder(key: string, patch: Partial<VisWorldInput["projects"][number]["folders"][number]>) {
    Object.assign(this.folder(key).input, patch);
    this.notify();
  }

  /** Change what waits for a reload on a device, or how the app reaches it. */
  updateDaemon(name: string, patch: Partial<Pick<VisWorldDaemon, "reloadScopes" | "connection" | "update" | "git">>) {
    Object.assign(this.daemon(name).input, patch);
    this.notify();
  }

  /** A device joins the workspace, as pairing one would. */
  addDaemon(daemon: VisWorldDaemon) {
    this.input.daemons.push(daemon);
    this.daemons.push(this.visDaemon(daemon));
    this.notify();
  }

  /** A device leaves the workspace; only devices without folders may. */
  removeDaemon(name: string) {
    const daemon = this.daemon(name);
    if (this.folders.some(folder => folder.daemon === daemon)) throw new Error(`Vis world daemon ${name} still has folders.`);
    this.daemons = this.daemons.filter(item => item !== daemon);
    this.input.daemons = this.input.daemons.filter(item => item !== daemon.input);
    this.notify();
  }

  /**
   * Start an operation the viewer asked for: reload all of a device's dirt or the picked scopes, or pull its update
   * (then reload). It runs until the returned finish is called; null without a device to run it on.
   */
  startOperation(daemonId: DaemonId | null, intent: { kind: "reload"; scopes: readonly string[] | null } | { kind: "pull"; reload: boolean }) {
    const daemon = daemonId ? this.daemons.find(item => item.id === daemonId) : this.daemons[0];
    if (!daemon) return null;
    const pulling = intent.kind === "pull";
    this.operation = {
      action: pulling ? intent.reload ? "pullAndReload" : "pull" : "reloadAll", phase: pulling ? "pulling" : "reloading",
      error: null, startedAt: NOW, daemonId: daemonId ?? null,
    };
    this.notify();
    return () => {
      const scopes = intent.kind === "reload" ? intent.scopes : null;
      if (pulling) daemon.input.update = null;
      if (!pulling || intent.reload) {
        daemon.input.reloadScopes = scopes
          ? daemon.input.reloadScopes?.filter(scope => !scopes.includes(scopeName(scope))) : [];
      }
      this.operation = IDLE_DEVICE_RELOAD_OPERATION;
      this.notify();
    };
  }

  private visDaemon(input: VisWorldDaemon): Daemon {
    return { id: DaemonIdSchema.parse(uuid(1, ++this.addedDaemons)), name: input.id, hostname: input.hostname ?? input.id, input };
  }

  private daemon(name: string) {
    const daemon = this.daemons.find(item => item.name === name);
    if (!daemon) throw new Error(`Vis world has no daemon ${name}.`);
    return daemon;
  }

  private connection(daemon: Daemon): WorkspaceDaemonFact["connection"] {
    return daemon.input.connection ?? (daemon.input.asleep ? "sleeping" : "current");
  }

  private offline(daemon: Daemon) {
    return this.connection(daemon) !== "current";
  }

  private notify() {
    for (const listener of [...this.listeners]) listener();
  }

  /**
   * A thread appears, as a new or promoted one would. `parent` names a thread whose home folder it joins, as an app
   * placing a promoted subagent by its parent would; a parent outside any folder leaves it top level.
   */
  addThread(thread: VisWorldThread, parent?: string) {
    (this.input.threads ??= []).push(thread);
    const added = this.visThread(thread);
    this.threads.push(added);
    const anchor = parent ? this.thread(parent) : null;
    const folder = anchor ? SidebarPlacement.homeFolderOf(this.placement, anchor.key) : null;
    if (folder) this.editHomeFolders({ kind: "join", folderId: folder.folderId, sourceKey: added.key });
    this.reconcile([added.key]);
  }

  removeThread(id: string) {
    const removed = this.thread(id);
    if (!removed) return;
    this.threads = this.threads.filter(thread => thread !== removed);
    this.input.threads = this.input.threads?.filter(thread => thread.id !== id);
    this.editHomeFolders({ kind: "leave", sourceKey: removed.key });
    this.reconcile([removed.key]);
  }

  private visDraft(input: VisWorldDraft): VisDraft {
    const folder = this.folder(input.folder);
    const draft: PresentationSnapshot["drafts"][number] = {
      id: input.id, logicalProjectId: folder.logicalProjectId, target: { daemonId: folder.daemon.id, projectId: folder.projectId },
      prompt: input.prompt, title: input.title ?? null,
      selection: { kind: "custom", settings: { agentPath: null, harness: "codex", model: "", reasoningEffort: null, serviceTier: null } },
      updatedAt: Math.floor(Date.now() / 1_000) * 1_000 - (input.minutesAgo ?? 1) * 60_000, revision: 1, phase: "unsent",
      pinned: Boolean(input.pinned), snoozed: Boolean(input.snoozed), launchId: null, acceptedThreadId: null, attachments: [],
    };
    const row = projectPresentationDraftRow(draft, this.logicalProjects(), null);
    return { folder, draft, key: getWorkbenchHomeThreadKey(folder.logicalProjectId, row.entry) };
  }

  /** The placement key of a thread or draft by id. */
  private memberKey(id: string) {
    return this.thread(id)?.key ?? this.drafts.find(draft => draft.draft.id === id)?.key ?? null;
  }

  private logicalProjects() {
    return [...new Set(this.folders.map(folder => folder.logicalProjectId))].map(id => ({
      id, locations: this.folders.filter(folder => folder.logicalProjectId === id).map(folder => ({
        target: { daemonId: folder.daemon.id, projectId: folder.projectId }, daemonId: folder.daemon.id,
        hostname: folder.daemon.hostname, name: folder.option.name, rootPath: folder.input.path, project: folder.option,
      })),
    }));
  }

  /** The app server's answer to the viewer's thread action: the change it makes, and whether it accepted it. */
  threadAction(threadId: string, action: SidebarThreadAction) {
    if (action.kind === "promote") return this.promoteSubagent(threadId);
    const thread = this.thread(threadId);
    const intent = resolveSidebarIntent({ kind: "thread", threadId, action }, this.listing());
    const next = thread && intent?.row ? intent.row(thread.key, thread.row) : null;
    if (!thread || !next || next.entryKind !== "thread") return false;
    thread.row = next;
    const input = this.input.threads?.find(candidate => candidate.id === threadId);
    if (input) Object.assign(input, {
      status: next.lifecycle.kind === "working" ? "working" : next.lifecycle.kind,
      settled: next.lifecycle.settled, archived: next.metadata.archived, pinned: next.metadata.pinned, snoozed: next.metadata.snoozed,
    });
    this.reconcile([thread.key]);
    return true;
  }

  /** A forwarded subagent leaves its parent as a top-level thread, joining a folder with the parent as the app places it. */
  private promoteSubagent(threadId: string) {
    const input = this.input.threads?.find(thread => thread.id === threadId);
    if (!input?.parent || !input.forwarded || input.settled) return false;
    const { parent, forwarded: _forwarded, ...promoted } = input;
    // A subagent is never placed, so it leaves without a folder edit.
    this.threads = this.threads.filter(thread => thread.row.threadId !== threadId);
    this.input.threads = this.input.threads?.filter(thread => thread !== input);
    this.addThread(promoted, parent);
    // The parent's attention fact counts its forwarded children, so its row changes with them.
    const parentIndex = this.threads.findIndex(thread => thread.row.threadId === parent);
    const parentInput = this.input.threads?.find(thread => thread.id === parent);
    if (parentIndex >= 0 && parentInput) {
      this.threads[parentIndex] = this.visThread(parentInput);
      this.reconcile([this.threads[parentIndex].key]);
    }
    return true;
  }

  /** The app server's answer to the viewer's away toggle. */
  setUserAway(away: boolean) {
    this.userAway = away;
    this.notify();
    return { away };
  }

  /** The app server's answer to the viewer's layout edit: the world takes the same placement. */
  layout(request: WorkspaceLayoutRequest) {
    if (request.action === "homeFolderEdit") {
      this.editHomeFolders(request.intent);
      this.reconcile([]);
      return;
    }
    const input = request.action === "homeEdit" ? { kind: "homeLayout" as const, intent: request.intent }
      : request.action === "projectEdit" ? { kind: "projectLayout" as const, logicalProjectId: request.logicalProjectId, intent: request.intent }
        : null;
    const intent = input ? resolveSidebarIntent(input, this.listing()) : null;
    if (!intent?.placement) return;
    const rows = new Map(this.threads.map(thread => [thread.key, thread.row] as const));
    for (const thread of this.threads) {
      const row = intent.row?.(thread.key, thread.row);
      if (row && row !== thread.row && row.entryKind === "thread") thread.row = row;
    }
    this.placement = intent.placement(this.placement, rows);
    if (request.action === "homeEdit") this.editHomeFolders({ kind: "leave", sourceKey: request.intent.sourceKey });
    this.reconcile([]);
  }

  private visThread(thread: VisWorldThread): VisThread {
    // Sidebar times read relative to the viewer's clock, so threads are placed against it, to the whole second rows carry.
    const now = Math.floor(Date.now() / 1_000) * 1_000;
    const folder = this.folder(thread.folder);
    const threadId = WorkbenchThreadIdSchema.parse(thread.id);
    if (thread.parent) return { folder, row: this.subagentRow(thread, folder, now), requiredTodos: thread.requiredTodos ?? 0, key: `subagent:${thread.id}` };
    const pending = thread.pendingQuestionnaire;
    const row = WorkbenchThreadSidebarThreadRowSchema.parse({
      activityAt: now - (thread.minutesAgo ?? 1) * 60_000, entryKind: "thread", title: thread.title,
      ...(thread.name ? { name: thread.name } : {}),
      provider: "codex", threadId,
      lifecycle: pending ? { kind: "needsAttention", reason: "pendingInput", requestKey: pending.id, settled: false }
        : lifecycleFor(thread.status ?? "completed", Boolean(thread.settled)),
      ...(pending ? { pendingQuestionnaire: { itemId: null, request: pending, requestKey: pending.id, turnId: null } } : {}),
      metadata: thread.archived ? { archived: true, pinned: false, snoozed: false }
        : { archived: false, pinned: Boolean(thread.pinned), snoozed: Boolean(thread.snoozed) },
      ...(thread.listening ? { listening: true, ...thread.status === "working" ? {} : { waitingFor: "events" } } : {}),
      ...this.forwardedAttention(thread.id),
      ...(thread.claimedPaths?.length ? { gitArc: {
        phase: "active", checkpointCommit: sha(`${thread.id}/checkpoint`), claimCount: thread.claimedPaths.length, proposals: [],
      } } : {}),
    });
    return {
      folder, row, requiredTodos: thread.requiredTodos ?? 0,
      key: getProjectQualifiedThreadDisplayKey(folder.logicalProjectId, getThreadDisplayThreadKey(threadId)),
    };
  }

  /** A parent's unsettled forwarded children, as its summary fact names them. */
  private forwardedOf(parentId: string) {
    return (this.input.threads ?? []).filter(child => child.parent === parentId && child.forwarded && !child.settled);
  }

  /** The summary fact listing a thread's forwarded children. */
  private forwardedChildren(parentId: string) {
    const forwarded = this.forwardedOf(parentId);
    return forwarded.length ? { forwardedSubagents: forwarded.map(child => WorkbenchThreadIdSchema.parse(child.id)) } : {};
  }

  /** What the daemon folds onto a top-level row: a forwarded descendant at any depth needs the user. */
  private forwardedAttention(parentId: string): { forwardedAttention?: true } {
    const asks = (id: string, seen: ReadonlySet<string>): boolean => this.forwardedOf(id).some(child => !seen.has(child.id)
      && (child.pendingQuestionnaire || child.status === "needsAttention" || asks(child.id, new Set([...seen, child.id]))));
    return asks(parentId, new Set([parentId])) ? { forwardedAttention: true } : {};
  }

  /** A subagent's lean row, as a summary lease reads it. */
  private subagentRow(thread: VisWorldThread, folder: Folder, now: number) {
    const siblings = (this.input.threads ?? []).filter(candidate => candidate.parent === thread.parent);
    const pending = thread.pendingQuestionnaire;
    const lifecycle = pending
      ? { kind: "needsAttention", reason: "pendingInput", requestKey: pending.id, settled: false }
      : lifecycleFor(thread.status ?? "completed", Boolean(thread.settled));
    return WorkbenchThreadSidebarThreadRowSchema.parse({
      activityAt: now - (thread.minutesAgo ?? 1) * 60_000, entryKind: "subagent", title: thread.title,
      name: thread.name ?? "Helper", createdAt: now - 3_600_000, cwd: folder.input.path,
      directSubagentIndex: Math.max(0, siblings.indexOf(thread)), lifecycle,
      parentThreadId: WorkbenchThreadIdSchema.parse(thread.parent), forwarded: Boolean(thread.forwarded) && !lifecycle.settled,
      profileId: "vis", profileName: "Codex", projectId: folder.projectId, provider: "codex",
      threadId: WorkbenchThreadIdSchema.parse(thread.id), updatedAt: now,
      ...(pending ? { pendingQuestionnaire: { itemId: null, request: pending, requestKey: pending.id, turnId: null } } : {}),
      ...(thread.claimedPaths?.length ? { gitArc: {
        phase: "active", checkpointCommit: sha(`${thread.id}/checkpoint`), claimCount: thread.claimedPaths.length, proposals: [],
      } } : {}),
    });
  }

  /** Listed threads: subagents live in their parent's tabs, and forwarded ones under its row. */
  private listed() {
    return this.threads.filter(thread => thread.row.entryKind === "thread");
  }

  private rows(): WorkbenchLogicalThreadRow[] {
    return [
      ...this.listed().map(({ folder, row }) => ({
        logicalProjectId: folder.logicalProjectId, location: { daemonId: folder.daemon.id, projectId: folder.projectId },
        hostname: folder.daemon.hostname, rootPath: folder.input.path, entry: row,
      })),
      ...this.drafts.map(({ draft }) => projectPresentationDraftRow(draft, this.logicalProjects(), null)),
    ];
  }

  private projected() {
    return projectWorkbenchThreadMembership(this.rows(), this.presentation());
  }

  /** Saved orders stay; changed keys take the server projection's place, and main and working re-sort. */
  private reconcile(keys: readonly string[]) {
    const projected = this.projected().placement;
    const listed = new Set(SidebarPlacement.keys(projected));
    const stale = SidebarPlacement.keys(this.placement).filter(key => !listed.has(key));
    const added = [...listed].filter(key => !SidebarPlacement.keys(this.placement).includes(key));
    const moved = [...listed].filter(key => SidebarPlacement.sectionOf(this.placement, key) !== SidebarPlacement.sectionOf(projected, key));
    let placement = SidebarPlacement.adopt(this.placement, projected, [...new Set([...keys, ...stale, ...added, ...moved])]);
    placement = {
      ...placement, main: projected.main, working: projected.working ?? [], settledCount: projected.settledCount,
      homeFolders: projected.homeFolders ?? [],
    };
    this.placement = placement;
    this.notify();
  }

  private draftMember({ folder, draft, key }: VisDraft) {
    return {
      key, homeKey: key, logicalProjectId: folder.logicalProjectId, location: { daemonId: folder.daemon.id, projectId: folder.projectId },
      hostname: folder.daemon.hostname, rootPath: folder.input.path, title: draft.title ?? draft.prompt, activityAt: draft.updatedAt,
      ref: { kind: "draft" as const, draftId: draft.id },
    };
  }

  private listing(): WorkbenchThreadListing {
    const members = [...this.listed().map(thread => this.member(thread)), ...this.drafts.map(draft => this.draftMember(draft))];
    return {
      members: Object.fromEntries(members.map(member => [member.key, member])),
      rows: this.rows(), placement: this.placement, archivedCount: 0,
      status: { listed: true, loading: false, error: "", settled: true },
    };
  }

  /** As the app server's membership projection builds it, carrying the row with its forwarded children folded on. */
  private member({ folder, row, key }: VisThread) {
    return {
      key, homeKey: key, logicalProjectId: folder.logicalProjectId, location: { daemonId: folder.daemon.id, projectId: folder.projectId },
      hostname: folder.daemon.hostname, rootPath: folder.input.path, title: row.title, activityAt: row.activityAt,
      ref: { kind: "thread" as const, threadId: row.threadId, provider: row.provider, row },
    };
  }

  /** The folder named `daemon:path`. */
  folder(key: string) {
    const folder = this.folders.find(item => item.key === key);
    if (!folder) throw new Error(`Vis world has no folder ${key}.`);
    return folder;
  }

  location(key: string): ProjectLocationReference {
    const folder = this.folder(key);
    return { daemonId: folder.daemon.id, projectId: folder.projectId };
  }

  daemonId(name: string) {
    return this.daemon(name).id;
  }

  /** The payload for a query, or null when the world does not model it. */
  observe(query: WorkspaceQuery): VisWorldPayload | null {
    const current = { phase: "current" as const, failure: null };
    switch (query.kind) {
      case "presentation": return { ...current, kind: "presentation", data: this.presentation() };
      case "appState": return { ...current, kind: "appState", data: this.appState(1) };
      case "projects": return { ...current, kind: "projects", data: this.projects() };
      case "projectGroups": {
        const ids = [...new Set(this.folders.map(folder => folder.logicalProjectId))];
        const holding = (keep: (row: WorkbenchThreadSidebarThreadRow) => boolean) => ids.filter(projectId =>
          this.threads.some(thread => thread.folder.logicalProjectId === projectId && keep(thread.row)));
        return { ...current, kind: "projectGroups", data: {
          orderedProjectIds: ids,
          unsettledProjectIds: holding(row => row.entryKind === "thread" && !row.metadata.archived && !row.lifecycle.settled),
          unarchivedProjectIds: holding(row => row.entryKind === "thread" && !row.metadata.archived),
        } };
      }
      case "projectSelection": return { ...current, kind: "projectSelection" };
      case "projectThreads": {
        const inQuery = ({ folder }: { folder: Folder }) => !query.projects
          || query.projects.some(project => project.kind === "logical" ? project.projectId === folder.logicalProjectId
            : project.location.daemonId === folder.daemon.id && project.location.projectId === folder.projectId);
        const listed = this.listed().filter(inQuery);
        const listedDrafts = this.drafts.filter(inQuery);
        const keys = new Set([...listed, ...listedDrafts].map(item => item.key));
        const placed = SidebarPlacement.keys(this.placement).filter(key => !keys.has(key))
          .reduce((kept, key) => SidebarPlacement.remove(kept, key), this.placement);
        // Like the app server, only the settled page the query asks for crosses; the count still covers them all.
        const settledKeys = SidebarPlacement.keys({ ...placed, main: [], archived: [], pinned: [], snoozed: [], working: [] });
        const unpaged = query.settledLimit === undefined ? [] : settledKeys.slice(query.settledLimit);
        const placement = unpaged.reduce((kept, key) => SidebarPlacement.remove(kept, key), placed);
        const paged = new Set(unpaged);
        return { ...current, kind: "projectThreads", data: {
          members: [
            ...listed.filter(thread => !paged.has(thread.key)).map(thread => this.member(thread)),
            ...listedDrafts.map(draft => this.draftMember(draft)),
          ],
          placement: { ...placement, settledCount: settledKeys.length },
          projects: this.folders.map(folder => ({ location: { daemonId: folder.daemon.id, projectId: folder.projectId }, ...current, archivedCount: 0 })),
        } };
      }
      case "archivedThreads": return { ...current, kind: "archivedThreads", data: { members: [], projects: [] } };
      case "threadSummaries": return { ...current, kind: "threadSummaries", data: Object.fromEntries(query.threadIds.map(threadId => {
        const thread = this.thread(threadId);
        return [threadId, thread ? {
          location: { daemonId: thread.folder.daemon.id, projectId: thread.folder.projectId }, logicalProjectId: thread.folder.logicalProjectId,
          summary: { facts: {
            ...thread.requiredTodos ? { requiredTodoCount: thread.requiredTodos } : {},
            ...this.forwardedChildren(threadId),
          }, row: thread.row },
        } : null];
      })) };
      case "threadOwner": {
        const thread = this.thread(query.threadId);
        const threadId = WorkbenchThreadIdSchema.safeParse(query.threadId);
        return { ...current, kind: "threadOwner", data: thread && threadId.success ? {
          phase: "current", identity: { threadId: threadId.data, projectId: thread.folder.projectId, provider: "claude" as const },
          location: { daemonId: thread.folder.daemon.id, projectId: thread.folder.projectId }, logicalProjectId: thread.folder.logicalProjectId,
        } : { phase: "unavailable", failure: null } };
      }
      case "thread": {
        const thread = this.thread(query.threadId);
        const input = this.input.threads?.find(item => item.id === query.threadId);
        const overlaps = input?.overlaps;
        const pending = input?.pendingQuestionnaire;
        const matches = (planned: boolean) => (overlaps ?? []).filter(overlap => Boolean(overlap.planned) === planned)
          .map(overlap => ({ threadId: WorkbenchThreadIdSchema.parse(overlap.thread), paths: overlap.paths }));
        // Only the facts a mockup feeds are observed; a thread without them stays as bare as before.
        const data = thread && (overlaps || pending || input?.runtime || input?.name) ? {
          claimIntersections: { plan: { active: matches(false), planned: matches(true) }, stashed: null },
          // A sidebar row's lean arc and plan are not an entry's full ones, and no mockup reads them from here yet.
          entries: [pending ? {
            ...thread.row, gitArc: null, gitArcPlan: null,
            lifecycle: { kind: "needsAttention" as const, reason: "pendingInput" as const, requestKey: pending.id, settled: false as const },
            pendingQuestionnaire: { itemId: null, request: pending, requestKey: pending.id, turnId: null },
          } : { ...thread.row, gitArc: null, gitArcPlan: null }],
          error: null, freshness: "fresh" as const, projectId: thread.folder.projectId, revision: 1,
          subscriptionId: uuid(3, 1), target: { kind: "provider" as const, threadId: thread.row.threadId },
          updateKind: "threadObservation" as const, version: 2 as const,
        } : null;
        const runtime = thread && input?.runtime ? { [thread.row.threadId]: input.runtime } : {};
        return { ...current, kind: "thread", data, runtime, owner: thread ? {
          phase: "current", logicalProjectId: thread.folder.logicalProjectId,
          location: { daemonId: thread.folder.daemon.id, projectId: thread.folder.projectId },
          identity: { provider: thread.row.provider, projectId: thread.folder.projectId, threadId: thread.row.threadId },
        } : { phase: "unavailable", failure: "This vis world has no such thread." } };
      }
      case "runtime": return { ...current, kind: "runtime", data: {
        frontendGeneration: null, reloadDirt: { dirtyScopes: [], error: null, pendingScopes: [] },
        updateScopes: this.daemons[0]?.input.update ? [] : null,
      } };
      case "reloadOperation": return { ...current, kind: "reloadOperation", data: this.operation };
      case "userAvailability": return { ...current, kind: "userAvailability", data: { away: this.userAway } };
      case "daemonRuntime": {
        // Without a daemon id the query asks for this device's daemon.
        const daemon = query.daemonId ? this.daemons.find(item => item.id === query.daemonId) : this.daemons[0];
        return { ...current, kind: "daemonRuntime", daemonId: query.daemonId ?? null, data: {
          dirtyScopes: (daemon?.input.reloadScopes ?? []).map((scope, _, all) => dirtScope(scope, all)), error: null, pendingScopes: [],
        } };
      }
      case "daemonUpdate": {
        const daemon = query.daemonId ? this.daemons.find(item => item.id === query.daemonId) : this.daemons[0];
        if (!daemon) return { ...current, kind: "daemonUpdate", daemonId: query.daemonId ?? null, data: null };
        // Like a daemon, "nothing to pull" is a current update, not a missing one.
        const update = daemon.input.update ?? { behind: 0 };
        const version = update.version === undefined ? 2620 : update.version;
        const head = update.head === undefined ? sha(daemon.name) : update.head;
        return { ...current, kind: "daemonUpdate", daemonId: query.daemonId ?? null, data: {
          state: !update.behind ? "current" : update.state ?? "available", reason: null, upstream: "origin/main",
          behind: update.behind, ahead: 0, conflicts: update.state === "conflict" ? ["app/client/index.tsx"] : [],
          lockfileChanged: Boolean(update.install), checkedAt: NOW,
          projectId: this.folders.find(folder => folder.daemon === daemon)?.projectId ?? null,
          failure: update.failed ? { at: NOW, logPath: "/tmp/update.log", message: "Install failed." } : null,
          head, version,
          predictedScopes: update.behind ? [dirtScope("server:core")] : null,
        } };
      }
      case "gitRuntimes": return { ...current, kind: "gitRuntimes", data: this.daemons.filter(daemon => !this.offline(daemon))
        .map(daemon => ({ daemonId: daemon.id, status: this.git(daemon) })) };
      case "network": {
        const here = this.daemons[0];
        return { ...current, kind: "network", data: here ? {
          daemon: { protocol: 1, daemonId: here.id, hostname: here.hostname, state: "ready", wakeEnabled: false },
          configuration: { mode: "localhost", hostServe: { enabled: false, port: 8080 }, members: [], privateAccess: null },
          runtime: {
            hostServe: { phase: "off", message: null, url: null },
            privateAccess: {
              phase: "off", message: null, url: null, hostname: null, nodeId: null, keyFingerprint: null, loginUrl: null,
              addresses: [], rootCertificate: null, rootFingerprint: null, certificateExpiresAt: null, pending: [],
            },
          },
          executable: { available: true, message: null }, hostPlatform: "win32", busy: false, failure: null,
        } : null };
      }
      case "accountLimits": return { ...current, kind: "accountLimits", data: null };
      case "stats": {
        const data = this.input.stats?.[query.request.section];
        return data ? { ...current, kind: "stats", refinement: "current", data } : null;
      }
      case "projectTree": return { ...current, kind: "projectTree", sourceGeneration: 0, data: null };
      case "projectFile": {
        const folder = this.at(query.location);
        const file = folder?.input.files?.[query.path];
        if (!folder || !file) return null;
        return { ...current, kind: "projectFile", data: {
          content: file.content, headContent: comparisonBase(file), mtimeMs: NOW, path: query.path, projectId: folder.projectId,
          updatedAt: new Date(NOW).toISOString(), changeSummary: null,
        } };
      }
      case "workingTreeSummary": {
        const folder = this.at(query.location);
        const unclaimed = folder ? folder.input.unclaimed ?? this.changedFiles(folder).length : 0;
        return folder ? { ...current, kind: "workingTreeSummary", data: {
          repositories: [{ rootId: "root", label: folder.option.name, dirty: Boolean(unclaimed), unclaimed }],
          errors: [],
        } } : null;
      }
      case "gitPeers": {
        const folder = this.at(query.location);
        return folder ? { ...current, kind: "gitPeers", data: {
          branch: this.branch(folder), upstream: folder.input.upstream ?? null, peers: this.peers(folder),
        } } : null;
      }
      case "gitBranches": {
        const folder = this.at(query.location);
        if (!folder) return null;
        const checkedOut = this.branch(folder);
        const names = [...new Set([...checkedOut ? [checkedOut] : [], ...folder.input.branches ?? []])];
        return { ...current, kind: "gitBranches", data: {
          current: checkedOut, head: this.head(folder),
          branches: names.map(name => ({
            name, head: name === checkedOut ? this.head(folder) : sha(`${folder.key}/${name}`), committedAt: NOW - HOUR,
            upstream: name === checkedOut ? folder.input.upstream ?? null : null, worktree: null,
          })),
        } };
      }
      case "gitHistory": {
        const folder = this.at(query.location);
        if (!folder) return null;
        const commits = (folder.input.commits ?? []).slice(0, query.limit).map((commit, index) => ({
          commit: sha(`${folder.identityKey}/${commit.subject}`), subject: commit.subject, author: commit.author ?? "eris",
          authoredAt: NOW - (commit.hoursAgo ?? index + 1) * HOUR, unpushed: Boolean(commit.unpushed), unsent: Boolean(commit.unsent),
        }));
        return { ...current, kind: "gitHistory", data: {
          branch: this.branch(folder), head: this.head(folder), commits, complete: commits.length === (folder.input.commits ?? []).length,
        } };
      }
      case "gitStashes": {
        const folder = this.at(query.location);
        return folder ? { ...current, kind: "gitStashes", data: { stashes: (folder.input.stashes ?? []).map((message, index) => ({
          sha: sha(`${folder.key}/stash/${message}`), index, message, createdAt: NOW - (index + 1) * HOUR,
        })) } } : null;
      }
      default: return null;
    }
  }

  /**
   * A daemon command's result, or null when the world does not model it. `location` is the folder a folder command
   * targets; `daemonId` the installation an installation command targets.
   */
  command(method: string, params: Record<string, unknown>, location: ProjectLocationReference | null, daemonId: string | null): object | null {
    const daemon = this.daemons.find(item => item.id === (location?.daemonId ?? daemonId));
    switch (method) {
      case "workbench/thread-state/title/set": {
        // The browser names the thread in an identity on the wire; the parsed request names it directly.
        const identity = params.identity;
        const threadId = typeof params.threadId === "string" ? params.threadId
          : identity && typeof identity === "object" && "threadId" in identity && typeof identity.threadId === "string" ? identity.threadId : null;
        if (!threadId || typeof params.title !== "string" || !params.title.trim()) return null;
        this.updateThread(threadId, { title: params.title.trim() });
        return { ok: true, threadId, title: params.title.trim() };
      }
      case "workbench/thread-state/forward/set": {
        const threadId = typeof params.threadId === "string" ? params.threadId : null;
        const input = threadId ? this.input.threads?.find(thread => thread.id === threadId && thread.parent) : null;
        if (!threadId || !input) return null;
        this.updateThread(threadId, { forwarded: Boolean(params.forwarded) });
        return { ok: true };
      }
      case "workbench/thread-state/settle": case "workbench/thread-state/restore": {
        const threadId = typeof params.threadId === "string" ? params.threadId : null;
        if (!threadId || !this.input.threads?.some(thread => thread.id === threadId && thread.parent)) return null;
        this.updateThread(threadId, { settled: method === "workbench/thread-state/settle" });
        return { ok: true };
      }
      case "git/arc/proposal/read": {
        const proposal = this.input.threads?.flatMap(thread => thread.proposals ?? [])
          .find(candidate => candidate.proposalId === params.proposalId);
        return proposal ? {
          amendTargetSha: null, baseCommit: null, committedSha: proposal.committedSha ?? null, description: proposal.description ?? "",
          changes: (proposal.changes ?? []).map(change => ({
            additions: change.additions, deletions: change.deletions, diff: "", path: change.path,
            kind: change.kind === "update" ? { type: "update" as const, move_path: null } : { type: change.kind },
          })),
          includeNewerAvailable: false, mode: "commit",
          paths: (proposal.changes ?? []).map(change => change.path), proposalId: proposal.proposalId, status: proposal.status,
          supersededByProposalId: null, supersededBySha: null, title: proposal.title, unavailableReason: null,
        } : null;
      }
      case "voice/configuration/read": return { selection: null };
      case "agents/list": return { data: [] };
      case "git-runtime/recheck": return daemon ? this.git(daemon) : null;
      case "git-runtime/upgrade": {
        if (!daemon) return null;
        const before = this.git(daemon);
        this.updateDaemon(daemon.name, { git: { state: "upgrading", version: before.version } });
        return this.git(daemon);
      }
      case "windows-sandbox/read": return { state: daemon?.input.platform === "windows" ? "ready" : "unsupported" };
      case "repo/runtime/read": return { platform: daemon?.input.platform ?? "linux", status: "available" };
      case "web-search/read": return { settings: { state: "unavailable", reason: "No search provider is configured.", selection: null } };
      case "thread-auto-resume/read": return { settings: THREAD_AUTO_RESUME_DEFAULTS };
      case "thread-auto-compact/read": return { settings: THREAD_AUTO_COMPACT_DEFAULTS };
      case "provider/runtime/read": return { data: (["claude", "opencode"] as const).map(provider => ({
        provider, version: "1.0.0", installedVersion: "1.0.0", state: "ready", error: null,
      })) };
      case "provider/account/read": return typeof params.provider === "string" ? { provider: params.provider, integrations: [], attempt: null } : null;
      case "provider/custom-models/read": return { data: null };
      case "models/list": return { data: [] };
      case "sandbox-network/read": return { data: [] };
      case "approval-review/read": return { selected: null, reviewers: [] };
      case "mcp-servers/read": return { servers: [] };
      case "local-capabilities/read": return { localCapabilities: { browseRawCommandsEnabled: false } };
      case "installation/record/read": return daemon ? { checkoutRoot: this.roots(daemon)[0] ?? "/git", record: { state: "current" } } : null;
      case "project/inaccessible/read": return { data: [], targets: [] };
      case "project/discovery-settings/read": return daemon ? { paths: this.roots(daemon) } : null;
      case "project/folders/list": {
        if (!daemon || typeof params.path !== "string") return null;
        const parent = params.path.replace(/\/+$/u, "") || "/";
        const prefix = parent === "/" ? "/" : `${parent}/`;
        const repositories = new Set(this.folders.filter(folder => folder.daemon.id === daemon.id).map(folder => folder.input.path));
        const known = [...repositories, ...this.input.daemons.find(item => item.id === daemon.name)?.dirs ?? []];
        const names = [...new Set(known.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length).split("/")[0]!))]
          .filter(Boolean).sort();
        return {
          path: parent, parentPath: parent === "/" ? null : parent.slice(0, parent.lastIndexOf("/")) || "/", truncated: false,
          entries: names.map(name => ({ name, path: `${prefix}${name}`, isGitRepository: repositories.has(`${prefix}${name}`) })),
        };
      }
      case "git/ref/mutate": {
        const folder = location ? this.at(location) : null;
        if (!folder) return null;
        if (params.action === "dropStash" || params.action === "restoreStash") {
          const stashes = folder.input.stashes ?? [];
          const index = stashes.findIndex(message => sha(`${folder.key}/stash/${message}`) === params.sha);
          if (index >= 0) this.updateFolder(folder.key, { stashes: stashes.filter((_message, at) => at !== index) });
        }
        if (params.action === "switchBranch" && typeof params.branch === "string") this.updateFolder(folder.key, { branch: params.branch });
        return { status: "complete", warnings: [], conflicts: [], worktree: null };
      }
      case "git/working-tree/read": {
        const folder = location ? this.at(location) : null;
        return folder ? { errors: [], repositories: [{
          rootId: "root", label: folder.option.name, cwd: folder.input.path, head: this.head(folder), tree: sha(`${folder.key}/tree`),
          branch: this.branch(folder), message: "", amendReason: null, blockedReason: null, files: this.changedFiles(folder), owners: [],
        }] } : null;
      }
      case "git/working-tree/diff": {
        const folder = location ? this.at(location) : null;
        const file = folder && typeof params.path === "string" ? folder.input.files?.[params.path] : undefined;
        if (!folder || !file || typeof params.path !== "string") return null;
        return { identity: String(params.identity ?? ""), patch: wholeFilePatch(params.path, file.head ?? null, file.content), unavailable: null };
      }
      case "project/file/read": {
        const folder = location ? this.at(location) : null;
        const file = folder && typeof params.path === "string" ? folder.input.files?.[params.path] : undefined;
        if (!folder || !file) return null;
        return {
          content: file.content, headContent: comparisonBase(file), mtimeMs: NOW, path: params.path,
          projectId: folder.projectId, updatedAt: new Date(NOW).toISOString(),
        };
      }
      case "project/file/save": {
        const folder = location ? this.at(location) : null;
        const file = folder && typeof params.path === "string" ? folder.input.files?.[params.path] : undefined;
        if (!folder || !file || typeof params.path !== "string" || typeof params.content !== "string") return null;
        this.updateFolder(folder.key, { files: { ...folder.input.files, [params.path]: { ...file, content: params.content } } });
        return { projectId: folder.projectId, path: params.path, mtimeMs: NOW, updatedAt: new Date(NOW).toISOString(), changes: {} };
      }
      case "git/working-tree/preview": {
        const folder = location ? this.at(location) : null;
        const file = folder && typeof params.path === "string" ? folder.input.files?.[params.path] : undefined;
        if (!file) return null;
        return {
          identity: String(params.identity ?? ""), before: file.head === undefined ? file.content : file.head, after: file.content,
          encoding: "text", mime: "text/plain", unavailable: null,
        };
      }
      default: return null;
    }
  }

  /** The folder's files whose content differs from their committed version, as a working-tree scan lists them. */
  private changedFiles(folder: Folder) {
    return Object.entries(folder.input.files ?? {}).flatMap(([path, file]) => {
      if (file.head === undefined || file.head === file.content) return [];
      const counts = lineCounts(file.head, file.content);
      return [{
        path, oldPath: null, status: file.head === null ? "A" as const : "M" as const,
        baseBlob: file.head === null ? null : sha(`${path}#head`), blob: sha(`${path}#${file.content}`),
        baseMode: "100644", mode: "100644", identity: sha(`${path}#${file.content}`).slice(0, 16),
        additions: counts.additions, deletions: counts.deletions, binary: false, partial: false, ownerIds: [],
      }];
    });
  }

  /** The app state the page starts with, and every acknowledgement after; writes are not kept. */
  appState(revision: number) {
    const rows = createEmptyWorkbenchClientStateRows();
    return {
      kind: revision === 1 ? "snapshot" as const : "delta" as const, daemonRegistrationId: "vis", oldestAvailableRevision: 0, revision,
      rows,
    };
  }

  private thread(threadId: string) {
    return this.threads.find(thread => thread.row.threadId === threadId) ?? null;
  }

  private git(daemon: Daemon): GitRuntimeStatus {
    return daemon.input.git ?? { state: "ready", version: "2.56.1" };
  }

  private roots(daemon: Folder["daemon"]) {
    return this.input.daemons.find(item => item.id === daemon.name)?.roots ?? ["/git"];
  }

  private at(location: ProjectLocationReference) {
    return this.folders.find(folder => folder.daemon.id === location.daemonId && folder.projectId === location.projectId) ?? null;
  }

  private branch(folder: Folder) {
    return folder.input.branch === undefined ? "main" : folder.input.branch;
  }

  private head(folder: Folder) {
    const newest = folder.input.commits?.[0];
    return newest ? sha(`${folder.identityKey}/${newest.subject}`) : sha(`${folder.key}/head`);
  }

  private relation(from: Folder, to: Folder) {
    const forward = this.input.sync?.find(item => item.from === from.key && item.to === to.key);
    if (forward) return { ahead: forward.ahead, behind: forward.behind ?? 0 };
    const backward = this.input.sync?.find(item => item.from === to.key && item.to === from.key);
    return backward ? { ahead: backward.behind ?? 0, behind: backward.ahead } : { ahead: 0, behind: 0 };
  }

  /** The project's other folders on any daemon except worktrees of this checkout, as the app's peer sync reports them. */
  private peers(folder: Folder): GitPeerStatus[] {
    const checkout = ProjectFolderAddress.checkoutRoot(folder.input.path);
    return this.folders.filter(other => other.logicalProjectId === folder.logicalProjectId && other !== folder
      && (other.daemon.id !== folder.daemon.id || ProjectFolderAddress.checkoutRoot(other.input.path) !== checkout))
      .map(other => {
        const base = { daemonId: other.daemon.id, projectId: other.projectId, hostname: other.daemon.hostname,
          rootPath: other.input.path, replaced: 0, failure: null };
        if (this.offline(other.daemon)) return { ...base, state: "offline", ahead: 0, behind: 0 };
        if (this.branch(other) !== this.branch(folder)) return { ...base, state: "otherBranch", ahead: 0, behind: 0 };
        return { ...base, state: "current", ...this.relation(folder, other) };
      });
  }

  private presentation(): PresentationSnapshot {
    const firstFolders = this.folders.filter((folder, index, all) =>
      all.findIndex(other => other.logicalProjectId === folder.logicalProjectId) === index);
    return {
      revision: 1,
      daemons: this.daemons.map(daemon => ({ id: daemon.id, hostname: daemon.hostname })),
      projects: firstFolders.map(folder => ({
        id: folder.logicalProjectId, matchKey: folder.identityKey, label: presentationProjectLabel(folder.identityKey, folder.input.path),
      })),
      locations: this.folders.map(folder => ({
        target: { daemonId: folder.daemon.id, projectId: folder.projectId }, logicalProjectId: folder.logicalProjectId,
        identityKey: folder.identityKey, name: folder.option.name, rootPath: folder.input.path,
      })),
      defaults: [], recentLaunches: this.recentLaunches(), drafts: this.drafts.map(({ draft }) => draft), members: [], divergences: [],
      sourceMappings: [], hiddenLocations: [], homeFolders: this.homeFolders,
    };
  }

  /** Each folder's newest launched thread, as accepted drafts leave them: a younger thread is a later revision. */
  private recentLaunches(): NonNullable<PresentationSnapshot["recentLaunches"]> {
    const newest = new Map<Folder, number>();
    for (const thread of this.input.threads ?? []) {
      if (thread.parent) continue;
      const folder = this.folder(thread.folder);
      newest.set(folder, Math.min(newest.get(folder) ?? Infinity, thread.minutesAgo ?? 1));
    }
    return [...newest].map(([folder, minutesAgo]) => ({
      logicalProjectId: folder.logicalProjectId, target: { daemonId: folder.daemon.id, projectId: folder.projectId },
      revision: Math.max(1, 1_000_000 - Math.round(minutesAgo)),
    }));
  }

  /** A home folder edit as the app server stores it, by its rules. */
  private editHomeFolders(intent: WorkspaceHomeFolderIntent) {
    this.homeFolders = HomeFolders.edit(this.homeFolders, HomeFolders.storedEdit(intent), key => ThreadDisplayKeySchema.parse(key));
  }

  /** A logical project's sidebar counts, from its unsettled, unarchived threads. */
  private summary(logicalProjectId: LogicalProjectId): WorkspaceProjects["summaries"][string] {
    const live = this.threads.filter(thread => thread.folder.logicalProjectId === logicalProjectId
      && thread.row.entryKind === "thread" && !thread.row.lifecycle.settled && !thread.row.metadata.archived);
    const count = (kind: string) => live.filter(thread => thread.row.lifecycle.kind === kind).length;
    return {
      counts: {
        completed: count("completed"), needsAttention: count("needsAttention"), needsAttentionActive: count("needsAttention"),
        proposedCommit: 0, stopped: count("stopped"), working: count("working"),
      },
      lastThreadUpdateAt: null, pinnedThreads: [],
      unsettledThreads: live.flatMap(({ folder, row }) => {
        const kind = row.lifecycle.kind;
        // Waiting on the user unsnoozed is the active kind, as the daemon's projection reports it.
        const status = kind === "needsAttention" ? "needsAttentionActive" : kind === "completed" || kind === "stopped" || kind === "working" ? kind : null;
        return status ? [{
          location: { daemonId: folder.daemon.id, projectId: folder.projectId },
          entry: WorkbenchProjectThreadSummaryEntrySchema.parse({
            activityAt: row.activityAt, provider: row.provider, status, threadId: row.threadId, title: row.title,
          }),
        }] : [];
      }).sort((left, right) => right.entry.activityAt - left.entry.activityAt),
    };
  }

  /** Logical projects through the app server's own projection; offline devices publish no catalogue. */
  private projects(): WorkspaceProjects {
    const ids = [...new Set(this.folders.map(folder => folder.logicalProjectId))];
    const catalogues = new Map(this.daemons.filter(daemon => !this.offline(daemon)).map(daemon => [
      daemon.id, this.folders.filter(folder => folder.daemon === daemon).map(folder => folder.option),
    ]));
    return {
      projects: projectLogicalProjects(this.presentation(), catalogues),
      observedProjects: [],
      summaries: Object.fromEntries(ids.map(id => [id, this.summary(id)])),
      sources: this.daemons.map(daemon => ({
        daemonId: daemon.id, hostname: daemon.hostname, connection: this.connection(daemon), generation: 1, failure: null,
      })),
      catalogues: this.daemons.map(daemon => ({ daemonId: daemon.id, phase: this.offline(daemon) ? "unavailable" : "current", failure: null })),
      navigation: [],
    };
  }
}
