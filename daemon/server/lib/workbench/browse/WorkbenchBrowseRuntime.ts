/*
 * Exports:
 * - WorkbenchBrowseExecutionContext: cwd-derived Browse project ownership.
 * - WorkbenchBrowseDaemonTransport: injectable warm daemon transport contract.
 * - WorkbenchBrowseProjectResolver: injected daemon project-catalog resolution port.
 * - WorkbenchBrowseProjectIdResolver: injected project-ID catalog resolution port.
 * - WorkbenchBrowseRuntimeProfileStore: injectable persistent-profile resolver contract.
 * - WorkbenchBrowseCallerWaiter: separate caller-visible deadlines from underlying daemon completion.
 * - prepareWorkbenchBrowseDaemonProcess: lower and detach a Browse child in lifecycle order.
 * - default WorkbenchBrowseRuntime: own warm Browse imports, per-session FIFO, daemon bootstrap, observation, and retirement.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { normalizeRelativePath } from "../../project-paths";
import { appRoot } from "../../project-root";
import type { ResolvedProject } from "../../project";
import type { WorkbenchBrowseCommandRequest, WorkbenchBrowseCommandResponse } from "workbench-shared/types";
import { lowerAgentProcessPriority } from "../../../process-helpers";
import { retireProcessTreeStartedBy } from "../../../owned-process-retirement";
import { logProcess } from "workbench-shared/process/process-log";
import type { AgentEndpointProjectResolver } from "../project/agent-endpoint-project";
import type { WorkbenchBrowseAgentCommand } from "./actions/browse-action-registry";
import type { BrowseJsonValue, BrowseRuntimeRequest } from "./actions/session-actions";
import WorkbenchBrowseDaemonClient, {
  WorkbenchBrowseDaemonTimeoutError,
  type WorkbenchBrowseDaemonRequestWithoutId,
} from "./WorkbenchBrowseDaemonClient";

export interface WorkbenchBrowseExecutionContext {
  cwd: string;
  owningRootPath: string;
  projectId: string | null;
  projectRootPath: string | null;
  workspaceRoots: Array<{ id: string; name: string; rootPath: string }>;
  workspaceRootPaths: string[];
}

export type WorkbenchBrowseProjectResolver = AgentEndpointProjectResolver;

export type WorkbenchBrowseProjectIdResolver = (
  projectId?: string | null,
) => Promise<ResolvedProject>;

export interface WorkbenchBrowseDaemonTransport {
  cleanupRuntimeFiles(session: string): Promise<void>;
  getRuntimeDirectoryPath(): string;
  initialize(): Promise<void>;
  listRuntimeSessionNames(): Promise<string[]>;
  readPid(session: string): Promise<number | null>;
  readPidFile(session: string): Promise<{ pid: number; writtenAt: number } | null>;
  request(
    session: string,
    request: WorkbenchBrowseDaemonRequestWithoutId,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BrowseJsonValue>;
}

export interface WorkbenchBrowseRuntimeProfileStore {
  resolveProfilePath(options: { persistent: boolean; sessionName: string }): Promise<string | null>;
}

/** Retires a recorded daemon pid only when it still names the process recorded at `startedBy`; resolves whether it did. */
type WorkbenchBrowseProcessRetirer = (pid: number, startedBy: number) => Promise<boolean>;
export type WorkbenchBrowseCallerWaiter = <TValue>(
  completion: Promise<TValue>,
  options: { deadline: number; message: string; signal?: AbortSignal },
) => Promise<TValue>;

class BrowseRetirementError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Browse retirement failed.", { cause });
  }
}

const IDLE_GATE = Promise.resolve();
const DAEMON_START_POLL_MS = 100;
/** How long a stop asks a daemon to close itself before retiring its process; a hung daemon never answers. */
const BROWSE_STOP_GRACE_MS = 5_000;
const BROWSE_LIVENESS_PROBE_MS = 1_000;

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function stdout(value: object) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function remainingTimeout(deadline: number, session: string) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new WorkbenchBrowseDaemonTimeoutError(`Browse session ${session} timed out.`);
  return Math.max(1, remaining);
}

const waitForCaller: WorkbenchBrowseCallerWaiter = async (completion, { deadline, message, signal }) => {
  const timeoutMs = Math.max(1, deadline - Date.now());
  if (signal?.aborted) throw signal.reason;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (operation: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      operation();
    };
    const abort = () => finish(() => reject(signal?.reason ?? new Error("Browse request cancelled.")));
    const timer = setTimeout(() => finish(() => reject(
      new WorkbenchBrowseDaemonTimeoutError(message),
    )), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    void completion.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
  });
};

function isObservationRequest(request: BrowseRuntimeRequest) {
  return request.kind === "status"
    || (request.kind === "command" && request.command === "screenshot");
}

export function prepareWorkbenchBrowseDaemonProcess(
  child: Pick<ReturnType<typeof spawn>, "pid" | "unref">,
  lowerPriority: typeof lowerAgentProcessPriority = lowerAgentProcessPriority,
) {
  lowerPriority(child);
  child.unref();
}

export default class WorkbenchBrowseRuntime {
  private readonly client: WorkbenchBrowseDaemonTransport;
  private readonly profileStore: WorkbenchBrowseRuntimeProfileStore | undefined;
  private readonly retireProcess: WorkbenchBrowseProcessRetirer;
  private readonly resolveProjectById: WorkbenchBrowseProjectIdResolver;
  private readonly resolveProjectFromCwd: WorkbenchBrowseProjectResolver;
  private readonly sessionTails = new Map<string, Promise<void>>();
  private readonly waitForCaller: WorkbenchBrowseCallerWaiter;

  constructor({
    client = new WorkbenchBrowseDaemonClient(),
    profileStore,
    retireProcess = retireProcessTreeStartedBy,
    resolveProjectById,
    resolveProjectFromCwd,
    waitForCaller: callerWaiter = waitForCaller,
  }: {
    client?: WorkbenchBrowseDaemonTransport;
    profileStore?: WorkbenchBrowseRuntimeProfileStore;
    retireProcess?: WorkbenchBrowseProcessRetirer;
    resolveProjectById: WorkbenchBrowseProjectIdResolver;
    resolveProjectFromCwd: WorkbenchBrowseProjectResolver;
    waitForCaller?: WorkbenchBrowseCallerWaiter;
  }) {
    this.client = client;
    this.profileStore = profileStore;
    this.retireProcess = retireProcess;
    this.resolveProjectById = resolveProjectById;
    this.resolveProjectFromCwd = resolveProjectFromCwd;
    this.waitForCaller = callerWaiter;
  }

  async initialize() {
    await this.client.initialize();
  }

  async resolveExecutionContext(
    request: Pick<WorkbenchBrowseCommandRequest, "cwd" | "projectId"> & { threadId?: string | null },
  ): Promise<WorkbenchBrowseExecutionContext> {
    if (request.cwd) {
      const resolution = await this.resolveProjectFromCwd(request.cwd, { endpointName: "Browse", ownerThreadId: request.threadId ?? null });
      return {
        cwd: resolution.cwd,
        owningRootPath: resolution.root.root,
        projectId: resolution.project.id,
        projectRootPath: normalizeRelativePath(resolution.project.root),
        workspaceRoots: resolution.project.roots.map((root) => ({ id: root.id, name: root.name, rootPath: root.root })),
        workspaceRootPaths: resolution.project.roots.map((root) => root.root),
      };
    }
    const project = await this.resolveProjectById(request.projectId);
    return {
      cwd: path.resolve(project.root),
      owningRootPath: project.root,
      projectId: project.id,
      projectRootPath: normalizeRelativePath(project.root),
      workspaceRoots: project.roots.map((root) => ({ id: root.id, name: root.name, rootPath: root.root })),
      workspaceRootPaths: project.roots.map((root) => root.root),
    };
  }

  async listRuntimeSessionNames() {
    return await this.client.listRuntimeSessionNames();
  }

  async readRuntimePid(session: string) {
    return await this.client.readPid(session);
  }

  async run(command: WorkbenchBrowseAgentCommand, execution: WorkbenchBrowseExecutionContext, signal?: AbortSignal): Promise<WorkbenchBrowseCommandResponse> {
    const startedAt = Date.now();
    const deadline = startedAt + command.runtimeRequest.timeoutMs;
    try {
      const execute = async () => await this.execute(command.runtimeRequest, execution, deadline);
      // A stop must never wait behind the command it may be retiring.
      const result = command.runtimeRequest.kind === "stop"
        ? await execute()
        : command.runtimeRequest.session && !isObservationRequest(command.runtimeRequest)
        ? await this.enqueueSession(command.runtimeRequest.session, execute, deadline, signal)
        : await this.waitForCaller(execute(), {
          deadline,
          message: `Browse session ${command.runtimeRequest.session ?? "request"} timed out.`,
          ...(signal ? { signal } : {}),
        });
      return {
        durationMs: Date.now() - startedAt,
        exitCode: 0,
        ok: true,
        stderr: "",
        stdout: stdout(result as object),
      };
    } catch (error) {
      return {
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "Browse runtime failed.",
        exitCode: 1,
        ok: false,
        stderr: "",
        stdout: "",
        timedOut: error instanceof WorkbenchBrowseDaemonTimeoutError || undefined,
      };
    }
  }

  async status(session: string, timeoutMs = 5_000, signal?: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    return await this.waitForCaller(this.readStatus(session, timeoutMs), {
      deadline,
      message: `Browse session ${session} status timed out.`,
      ...(signal ? { signal } : {}),
    });
  }

  async inspectStatus(session: string, timeoutMs = 5_000, signal?: AbortSignal) {
    return await this.status(session, timeoutMs, signal);
  }

  /** Whether the session's daemon is up: answering, or busy past the probe; a session that is neither cannot serve commands. */
  async isRunning(session: string, signal?: AbortSignal) {
    try {
      return Boolean(await this.status(session, BROWSE_LIVENESS_PROBE_MS, signal));
    } catch (error) {
      if (signal?.aborted) throw error;
      return error instanceof WorkbenchBrowseDaemonTimeoutError;
    }
  }

  /**
   * Asks the daemon to close itself (unless forced), then retires whatever recorded process remains. Never queues behind
   * the session's commands, and never waits on a hung daemon past the grace period.
   */
  async stop(session: string, { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}) {
    const closed = force ? false : await this.closeGracefully(session, signal);
    const retired = await this.retireSession(session);
    return { stopped: closed || retired };
  }

  private async execute(request: BrowseRuntimeRequest, execution: WorkbenchBrowseExecutionContext, deadline: number) {
    switch (request.kind) {
      case "doctor": {
        const status = request.session ? await this.readStatus(request.session, remainingTimeout(deadline, request.session)) : null;
        return {
          checks: [
            { message: "Workbench warm Browse runtime imported", name: "runtime", status: "ok" },
            { message: request.session ?? "no session selected", name: "session", status: "ok" },
            { message: status ? "active daemon" : "no active daemon", name: "daemon", status: "ok" },
          ],
          session: request.session,
          status,
          verdict: "ok",
        };
      }
      case "status":
        return await this.readStatus(request.session, remainingTimeout(deadline, request.session)) ?? {
          browserConnected: false,
          initialized: false,
          session: request.session,
        };
      case "stop":
        return await this.stop(request.session, { force: request.force });
      case "open": {
        await this.ensureDaemon(request, execution, deadline);
        const timeoutMs = remainingTimeout(deadline, request.session);
        return await this.client.request(request.session, {
          timeoutMs,
          type: "open",
          url: request.params.url,
          waitUntil: request.params.waitUntil,
        }, timeoutMs);
      }
      case "command": {
        // A busy page can delay the daemon's status response; give it the command's own deadline so a slow but live session is not retired.
        const status = await this.readStatus(request.session, remainingTimeout(deadline, request.session));
        if (!status) throw new Error(`Browse session ${request.session} is not running. Open it before sending browser commands.`);
        const timeoutMs = remainingTimeout(deadline, request.session);
        return await this.client.request(request.session, {
          command: request.command,
          params: request.params,
          type: "command",
        }, timeoutMs);
      }
    }
  }

  private async ensureDaemon(request: Extract<BrowseRuntimeRequest, { kind: "open" }>, execution: WorkbenchBrowseExecutionContext, deadline: number, signal?: AbortSignal) {
    const existing = await this.readStatus(request.session, Math.min(remainingTimeout(deadline, request.session), 1_000), signal);
    if (existing) return;
    await this.retireSession(request.session);
    if (signal?.aborted) throw signal.reason;
    const daemonEntrypoint = path.join(appRoot, "server", "lib", "workbench", "browse", "run-browse-daemon.mjs");
    await fs.access(daemonEntrypoint);
    if (!this.profileStore) throw new Error("Browse launch requires a persistent-profile catalogue.");
    const profilePath = await this.profileStore.resolveProfilePath({ persistent: request.persistent, sessionName: request.session });
    const target = { headless: request.mode === "headless", kind: "managed-local" };
    const child = spawn(process.execPath, [daemonEntrypoint, "--session", request.session, "--target", JSON.stringify(target)], {
      cwd: execution.cwd,
      detached: true,
      env: {
        ...process.env,
        BROWSERBASE_TELEMETRY_DISABLED: "1",
        BROWSE_DAEMON_DIR: this.client.getRuntimeDirectoryPath(),
        BROWSE_DISABLE_UPDATE_CHECK: "1",
        WORKBENCH_BROWSE_DOWNLOADS_PATH: execution.cwd,
        ...(profilePath ? { WORKBENCH_BROWSE_USER_DATA_DIR: profilePath } : {}),
      },
      shell: false,
      stdio: "ignore",
      windowsHide: request.mode === "headless",
    });
    prepareWorkbenchBrowseDaemonProcess(child);
    // The command's own deadline owns how long a cold daemon may take; a fixed cap killed valid slow starts.
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason;
      const status = await this.readStatus(request.session, Math.min(remainingTimeout(deadline, request.session), 1_000), signal);
      if (status) return;
      await delay(DAEMON_START_POLL_MS);
    }
    throw new WorkbenchBrowseDaemonTimeoutError(`Browse session ${request.session} daemon did not start before its deadline.`);
  }

  private async readStatus(session: string, timeoutMs: number, signal?: AbortSignal) {
    if (!await this.client.readPid(session)) return null;
    try {
      return await this.client.request(session, { type: "status" }, timeoutMs, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EPIPE") return null;
      throw error;
    }
  }

  /** Retires the recorded daemon, if that pid still names it, and removes its runtime files; resolves whether it retired one. */
  private async retireSession(session: string) {
    try {
      const recorded = await this.client.readPidFile(session);
      const retired = recorded ? await this.retireProcess(recorded.pid, recorded.writtenAt) : false;
      await this.client.cleanupRuntimeFiles(session);
      return retired;
    } catch (error) {
      logProcess({ source: "BROWSE", subject: `session ${session} retirement`, status: "failed", error });
      throw new BrowseRetirementError(error);
    }
  }

  /** Whether the daemon answered and accepted a stop within the grace period. */
  private async closeGracefully(session: string, signal?: AbortSignal) {
    const deadline = Date.now() + BROWSE_STOP_GRACE_MS;
    const close = async () => {
      if (!await this.readStatus(session, BROWSE_STOP_GRACE_MS, signal)) return false;
      await this.client.request(session, { type: "stop" }, remainingTimeout(deadline, session), signal);
      return true;
    };
    try {
      return await this.waitForCaller(close(), {
        deadline,
        message: `Browse session ${session} did not stop within ${BROWSE_STOP_GRACE_MS / 1_000}s.`,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      return false;
    }
  }

  private async enqueueSession<TValue>(
    session: string,
    task: () => Promise<TValue>,
    deadline: number,
    signal?: AbortSignal,
  ) {
    const previous = this.sessionTails.get(session) ?? IDLE_GATE;
    let release: () => void = () => {};
    const ownCompletion = new Promise<void>((resolve) => { release = resolve; });
    const current = previous.then(async () => await ownCompletion);
    this.sessionTails.set(session, current);
    let entered = false;
    try {
      await this.waitForCaller(previous, {
        deadline,
        message: `Browse session ${session} timed out while waiting for its previous command.`,
        ...(signal ? { signal } : {}),
      });
      entered = true;
      const completion = task();
      void completion.then(release, release);
      return await this.waitForCaller(completion, {
        deadline,
        message: `Browse session ${session} timed out.`,
        ...(signal ? { signal } : {}),
      });
    } finally {
      if (!entered) release();
      void current.then(() => {
        if (this.sessionTails.get(session) === current) this.sessionTails.delete(session);
      });
    }
  }
}
