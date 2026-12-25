/*
 * Exports:
 * - BROWSE_THREAD_SESSION_LIMIT: how many agent Browse sessions one thread may hold open at once.
 * - BrowseOpenAdmission: whether a thread may open a session, and the warning its other open sessions earn.
 * - default WorkbenchBrowseSessionController: admit, list, stop and forget Workbench-owned Browse sessions, and stop every
 *   session of a settled thread.
 */
import type {
  WorkbenchBrowseAgentResponse,
  WorkbenchBrowseCommandResponse,
  WorkbenchBrowseSessionControlRequest,
  WorkbenchBrowseSessionControlResponse,
  WorkbenchBrowseSessionLifecycleState,
  WorkbenchBrowseSessionListRequest,
  WorkbenchBrowseSessionListResponse,
  WorkbenchBrowseSessionMode,
  WorkbenchBrowseSessionSource,
  WorkbenchBrowseSessionSummary,
} from "workbench-shared/types";
import { isVisBrowseSession } from "workbench-shared/workbench/vis/vis-contract";
import type WorkbenchBrowseProfileStore from "./WorkbenchBrowseProfileStore";
import type WorkbenchBrowseRuntime from "./WorkbenchBrowseRuntime";
import type WorkbenchBrowseSessionRegistry from "./WorkbenchBrowseSessionRegistry";
import type { WorkbenchBrowseSessionRecord } from "./WorkbenchBrowseSessionRegistry";

export const BROWSE_THREAD_SESSION_LIMIT = 3;
const MAX_SESSION_STATUS_PROBE_MS = 1_000;
const SESSION_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/u;

export type BrowseOpenAdmission = { admitted: true; warning: string | null } | { admitted: false; error: string };

type BrowseProfilePort = Pick<WorkbenchBrowseProfileStore, "forgetPersistentSession">;
type BrowseRegistryPort = Pick<WorkbenchBrowseSessionRegistry,
  | "forget"
  | "list"
  | "listByProjectId"
  | "listByThreadId"
  | "listOwnedThreadIds"
  | "remember"
>;
type BrowseRuntimePort = Pick<WorkbenchBrowseRuntime,
  | "inspectStatus"
  | "isRunning"
  | "listRuntimeSessionNames"
  | "readRuntimePid"
  | "resolveExecutionContext"
  | "stop"
>;

interface BrowseStatusPayload {
  browserConnected?: boolean;
  initialized?: boolean;
  mode?: WorkbenchBrowseSessionMode | (string & {}) | null;
  pages?: unknown[];
  pid?: number;
  session?: string;
  target?: {
    headless?: boolean;
    kind?: string;
  };
}

export default class WorkbenchBrowseSessionController {
  private readonly profileStore: BrowseProfilePort;
  private readonly registry: BrowseRegistryPort;
  private readonly runtime: BrowseRuntimePort;

  constructor({
    runtime,
    profileStore,
    registry,
  }: {
    runtime: BrowseRuntimePort;
    profileStore: BrowseProfilePort;
    registry: BrowseRegistryPort;
  }) {
    this.runtime = runtime;
    this.profileStore = profileStore;
    this.registry = registry;
  }

  /**
   * Registers `session` before it opens, so a failed open still leaves an owner, and counts the thread's other live agent
   * sessions: some earn a warning, the limit refuses the open. Navigating a running session starts no browser, so it and
   * vis-owned sessions skip the count; recorded sessions that no longer serve are retired instead of counted.
   */
  async admitOpen(
    input: Parameters<WorkbenchBrowseSessionController["rememberSession"]>[0],
    signal?: AbortSignal,
  ): Promise<BrowseOpenAdmission> {
    const counted = !isVisBrowseSession(input.name) && !(await this.runtime.isRunning(input.name, signal));
    const open: string[] = [];
    if (counted) {
      for (const other of await this.registry.listByThreadId(input.threadId)) {
        if (other.name === input.name || isVisBrowseSession(other.name)) continue;
        if (await this.runtime.isRunning(other.name, signal)) {
          open.push(other.name);
        } else {
          await this.runtime.stop(other.name, { force: true, signal });
          await this.registry.forget(other.name);
        }
      }
    }
    if (open.length >= BROWSE_THREAD_SESSION_LIMIT) {
      return {
        admitted: false,
        error: `Browse session ${input.name} was not opened: this thread already has ${open.length} open sessions `
          + `(${open.join(", ")}). Stop one with browse_stop or reuse it.`,
      };
    }
    await this.rememberSession(input);
    return {
      admitted: true,
      warning: open.length
        ? `Browse sessions ${open.join(", ")} are still open in this thread. Stop the ones you are done with (browse_stop) `
          + `or reuse one; a thread holds at most ${BROWSE_THREAD_SESSION_LIMIT}.`
        : null,
    };
  }

  /** Stops every session a thread owns, its vis checks included; resolves how many it stopped. */
  async stopThreadSessions(threadId: string, signal?: AbortSignal) {
    let stopped = 0;
    for (const session of await this.registry.listByThreadId(threadId)) {
      if ((await this.runtime.stop(session.name, { signal })).stopped) stopped += 1;
      await this.registry.forget(session.name);
    }
    return stopped;
  }

  /** Stops the sessions of owners that settled while nothing was following them; unknown owners keep theirs. */
  async stopSettledThreadSessions(settled: (threadId: string) => Promise<boolean | null>, signal?: AbortSignal) {
    for (const threadId of await this.registry.listOwnedThreadIds()) {
      if (await settled(threadId) === true) await this.stopThreadSessions(threadId, signal);
    }
  }

  async cleanupThreadSessions({
    cwd,
    force,
    projectId,
    sessions,
    threadId,
    timeoutMs,
  }: {
    cwd?: string | null;
    force: boolean;
    projectId?: string | null;
    sessions: string[] | null;
    threadId: string;
    timeoutMs?: number | null;
  }, signal?: AbortSignal): Promise<WorkbenchBrowseAgentResponse> {
    const startedAt = Date.now();
    const registeredSessions = sessions ?? (await this.registry.listByThreadId(threadId)).map((session) => session.name);
    const sessionNames = [...new Set(registeredSessions)];
    const cleanupResults: WorkbenchBrowseCommandResponse[] = [];

    for (const session of sessionNames) {
      const result = await this.stopSession({
        action: "stop",
        cwd: cwd ?? null,
        force,
        projectId: projectId ?? null,
        session,
        threadId,
        timeoutMs: timeoutMs ?? null,
    }, signal);
      if (result.result) {
        cleanupResults.push(result.result);
      }
    }

    const ok = cleanupResults.every((result) => result.ok);
    return {
      action: "cleanup",
      cleanupResults,
      durationMs: Date.now() - startedAt,
      exitCode: ok ? 0 : null,
      ok,
      stderr: cleanupResults.map((result) => result.stderr).filter(Boolean).join("\n"),
      stdout: JSON.stringify({
        cleanedSessions: cleanupResults.filter((result) => result.ok).length,
        sessions: sessionNames,
      }, null, 2),
    };
  }

  async forgetSession(sessionName: string) {
    if (!isValidSessionName(sessionName)) {
      throw new Error("Browse session name is invalid.");
    }
    await this.registry.forget(sessionName);
  }

  async forgetPersistentSession({
    cwd,
    projectId,
    session,
    threadId,
    timeoutMs,
  }: {
    cwd?: string | null;
    projectId?: string | null;
    session: string;
    threadId: string;
    timeoutMs?: number | null;
  }, signal?: AbortSignal): Promise<WorkbenchBrowseAgentResponse> {
    if (!isValidSessionName(session)) {
      throw new Error("Browse session name is invalid.");
    }

    const startedAt = Date.now();
    const stopResult = await this.stopSession({
      action: "stop",
      cwd: cwd ?? null,
      force: false,
      projectId: projectId ?? null,
      session,
      threadId,
      timeoutMs: timeoutMs ?? null,
    }, signal);
    if (stopResult.result && !stopResult.result.ok) {
      return {
        action: "forget",
        durationMs: Date.now() - startedAt,
        error: stopResult.result.error ?? "Unable to stop Browse session before forgetting its persistent profile.",
        exitCode: stopResult.result.exitCode,
        ok: false,
        stderr: stopResult.result.stderr,
        stdout: stopResult.result.stdout,
        timedOut: stopResult.result.timedOut,
      };
    }

    const forgottenProfile = await this.profileStore.forgetPersistentSession(session);
    await this.registry.forget(session);
    return {
      action: "forget",
      durationMs: Date.now() - startedAt,
      exitCode: 0,
      ok: true,
      stderr: "",
      stdout: JSON.stringify({
        forgotPersistentProfile: Boolean(forgottenProfile),
        profilePath: forgottenProfile?.profilePath ?? null,
        session,
        stopped: stopResult.stopped,
      }, null, 2),
    };
  }

  async listSessions(request: WorkbenchBrowseSessionListRequest, signal?: AbortSignal): Promise<WorkbenchBrowseSessionListResponse> {
    const executionContext = await this.runtime.resolveExecutionContext({
      cwd: request.cwd ?? null,
      projectId: request.projectId ?? null,
      threadId: request.threadId ?? null,
    });
    const includeRuntime = request.includeRuntime !== false;
    const records = request.threadId
      ? await this.registry.listByThreadId(request.threadId)
      : executionContext.projectId
        ? await this.registry.listByProjectId(executionContext.projectId)
        : await this.registry.list();
    const recordsByName = new Map(records.map((record) => [record.name, record]));
    const runtimeSessionNames = includeRuntime ? await this.runtime.listRuntimeSessionNames() : [];
    const sessionNames = [...new Set([
      ...records.map((record) => record.name),
      ...runtimeSessionNames.filter((sessionName) => !executionContext.projectId || recordsByName.has(sessionName)),
    ])].sort((left, right) => left.localeCompare(right));

    const sessions = await Promise.all(sessionNames.map((sessionName) => (
      this.buildSessionSummary(sessionName, recordsByName.get(sessionName) ?? null, {
        cwd: request.cwd ?? null,
        projectId: request.projectId ?? executionContext.projectId,
        threadId: request.threadId ?? null,
      }, runtimeSessionNames.includes(sessionName), request.timeoutMs, signal)
    )));

    return {
      generatedAt: new Date().toISOString(),
      projectId: executionContext.projectId,
      sessions,
    };
  }

  async rememberSession({
    cwd,
    mode,
    name,
    projectId,
    projectRootPath,
    threadId,
  }: {
    cwd: string | null;
    mode: WorkbenchBrowseSessionMode | null;
    name: string;
    projectId: string | null;
    projectRootPath: string | null;
    threadId: string;
  }) {
    await this.registry.remember({
      cwd,
      mode,
      name,
      projectId,
      projectRootPath,
      threadId,
    });
  }

  async stopSession(request: WorkbenchBrowseSessionControlRequest, signal?: AbortSignal): Promise<WorkbenchBrowseSessionControlResponse> {
    if (!isValidSessionName(request.session)) {
      throw new Error("Browse session name is invalid.");
    }

    const projectContext = await this.runtime.resolveExecutionContext({
      cwd: request.cwd ?? null,
      projectId: request.projectId ?? null,
      threadId: request.threadId ?? null,
    });
    const existing = (await this.registry.list()).find((session) => session.name === request.session) ?? null;
    if (existing?.projectId && projectContext.projectId && existing.projectId !== projectContext.projectId) {
      throw new Error("Browse session belongs to a different project.");
    }

    if (request.action === "forget") {
      await this.registry.forget(request.session);
      return {
        result: null,
        session: null,
        stopped: false,
      };
    }

    const startedAt = Date.now();
    let result: WorkbenchBrowseCommandResponse;
    try {
      const stopped = await this.runtime.stop(request.session, { force: request.force === true, signal });
      result = {
        durationMs: Date.now() - startedAt,
        exitCode: 0,
        ok: true,
        stderr: "",
        stdout: `${JSON.stringify(stopped, null, 2)}\n`,
      };
    } catch (error) {
      result = {
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "Unable to stop Browse session.",
        exitCode: 1,
        ok: false,
        stderr: "",
        stdout: "",
      };
    }
    if (result.ok) {
      await this.registry.forget(request.session);
    }

    return {
      result,
      session: result.ok
        ? null
        : await this.buildSessionSummary(request.session, existing, {
          cwd: request.cwd ?? null,
          projectId: request.projectId ?? projectContext.projectId,
          threadId: request.threadId ?? existing?.threadId ?? null,
        }, true, request.timeoutMs, signal),
      stopped: result.ok,
    };
  }

  private async buildSessionSummary(
    sessionName: string,
    record: WorkbenchBrowseSessionRecord | null,
    request: {
      cwd: string | null;
      projectId: string | null;
      threadId: string | null;
    },
    hasRuntimeFiles: boolean,
    timeoutMs?: number | null,
    signal?: AbortSignal,
  ): Promise<WorkbenchBrowseSessionSummary> {
    const statusStartedAt = Date.now();
    let statusResult: WorkbenchBrowseCommandResponse;
    try {
      const statusValue = await this.runtime.inspectStatus(
        sessionName,
        Math.max(1, Math.min(timeoutMs ?? MAX_SESSION_STATUS_PROBE_MS, MAX_SESSION_STATUS_PROBE_MS)),
        signal,
      );
      statusResult = {
        durationMs: Date.now() - statusStartedAt,
        exitCode: 0,
        ok: true,
        stderr: "",
        stdout: `${JSON.stringify(statusValue, null, 2)}\n`,
      };
    } catch (error) {
      statusResult = {
        durationMs: Date.now() - statusStartedAt,
        error: error instanceof Error ? error.message : "Unable to read Browse session status.",
        exitCode: 1,
        ok: false,
        stderr: "",
        stdout: "",
      };
    }
    const status = parseBrowseStatus(statusResult);
    const pid = status.pid ?? await this.runtime.readRuntimePid(sessionName).catch(() => null);
    return {
      browserConnected: status.browserConnected,
      cwd: record?.cwd ?? null,
      initialized: status.initialized,
      lastActionAt: record?.lastActionAt ?? null,
      mode: record?.mode ?? status.mode,
      name: sessionName,
      pid,
      projectId: record?.projectId ?? null,
      projectRootPath: record?.projectRootPath ?? null,
      source: getSessionSource(Boolean(record), hasRuntimeFiles),
      state: getSessionState({
        hasRecord: Boolean(record),
        hasRuntimeFiles,
        status,
        statusResult,
      }),
      statusError: status.error ?? statusResult.error ?? null,
      threadId: record?.threadId ?? null,
    };
  }
}

function getSessionSource(hasRecord: boolean, hasRuntimeFiles: boolean): WorkbenchBrowseSessionSource {
  if (hasRecord && hasRuntimeFiles) {
    return "registry-and-runtime";
  }
  return hasRecord ? "registry" : "runtime";
}

function getSessionState({
  hasRecord,
  hasRuntimeFiles,
  status,
  statusResult,
}: {
  hasRecord: boolean;
  hasRuntimeFiles: boolean;
  status: ReturnType<typeof parseBrowseStatus>;
  statusResult: WorkbenchBrowseCommandResponse;
}): WorkbenchBrowseSessionLifecycleState {
  if (status.browserConnected || status.initialized) {
    return "running";
  }
  if (!hasRecord && hasRuntimeFiles) {
    return "orphan";
  }
  if (!statusResult.ok || status.error || statusResult.timedOut) {
    return hasRuntimeFiles ? "stale" : "unknown";
  }
  if (hasRecord) {
    return "stopped";
  }
  return "unknown";
}

function isValidSessionName(value: string) {
  return SESSION_NAME_PATTERN.test(value);
}

function normalizeMode(value: unknown) {
  return value === "headed" || value === "headless" ? value : null;
}

function parseBrowseStatus(result: WorkbenchBrowseCommandResponse): {
  browserConnected: boolean | null;
  error: string | null;
  initialized: boolean | null;
  mode: WorkbenchBrowseSessionMode | null;
  pid: number | null;
} {
  if (!result.ok) {
    return {
      browserConnected: null,
      error: result.error || result.stderr || "Unable to read Browse session status.",
      initialized: null,
      mode: null,
      pid: null,
    };
  }

  try {
    const parsed = JSON.parse(result.stdout) as BrowseStatusPayload | null;
    if (!parsed) {
      return {
        browserConnected: null,
        error: null,
        initialized: null,
        mode: null,
        pid: null,
      };
    }
    const targetHeadless = parsed.target?.headless;
    return {
      browserConnected: typeof parsed.browserConnected === "boolean" ? parsed.browserConnected : null,
      error: null,
      initialized: typeof parsed.initialized === "boolean" ? parsed.initialized : null,
      mode: normalizeMode(parsed.mode) ?? (typeof targetHeadless === "boolean" ? targetHeadless ? "headless" : "headed" : null),
      pid: typeof parsed.pid === "number" && Number.isFinite(parsed.pid) ? parsed.pid : null,
    };
  } catch (error) {
    return {
      browserConnected: null,
      error: error instanceof Error ? error.message : "Unable to parse Browse session status.",
      initialized: null,
      mode: null,
      pid: null,
    };
  }
}
