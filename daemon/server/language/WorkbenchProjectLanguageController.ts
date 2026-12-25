/*
 * Exports:
 * - LanguageSessionPort: what the controller needs of one project's session.
 * - WorkbenchProjectLanguageControllerOptions: project resolution, documents, session creation, logging and idle timing.
 * - default WorkbenchProjectLanguageController: own one language session per project folder: start it for the first
 *   observed document, keep it while any is observed and for an idle grace after, and route document facts and feature
 *   requests to it.
 */
import path from "node:path";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { LanguageDocumentFact, LanguageFeatureRequest } from "workbench-shared/workbench/language/project-language";
import type { ResolvedProject } from "../lib/project";
import DxlintLanguageSession, { resolveDxlintServer } from "./DxlintLanguageSession";
import { createProjectPaths } from "./lsp-conversion";
import type WorkbenchProjectDocumentController from "./WorkbenchProjectDocumentController";

export type LanguageSessionPort = Pick<DxlintLanguageSession, "start" | "restart" | "restartServers" | "dispose" | "observe" | "fact" | "request">;

export interface WorkbenchProjectLanguageControllerOptions {
  resolveProjectById(projectId: string): Promise<ResolvedProject>;
  documents: WorkbenchProjectDocumentController;
  /** Where each project's running dxlint copies live. */
  copiesRoot: string;
  log: ProcessLogPort;
  createSession?: (project: ResolvedProject, onChange: () => void) => LanguageSessionPort;
  idleMs?: number;
  setTimer?: (run: () => void, ms: number) => () => void;
}

/** Long enough that switching away and back keeps the scan and hosted servers warm. */
const IDLE_MS = 10 * 60_000;

interface Session {
  session: LanguageSessionPort | null;
  /** Resolving the project; observers that arrive meanwhile wait on it. */
  ready: Promise<LanguageSessionPort>;
  listeners: Set<() => void>;
  stopIdle: (() => void) | null;
}

const UNAVAILABLE: LanguageDocumentFact = {
  status: { phase: "starting", message: null }, version: null, draft: false, diagnostics: [], refreshRevision: 0,
};

export default class WorkbenchProjectLanguageController {
  readonly #sessions = new Map<string, Session>();
  #disposed = false;

  constructor(private readonly options: WorkbenchProjectLanguageControllerOptions) {}

  observe(projectId: string, filePath: string, listener: () => void) {
    if (this.#disposed) throw new Error("Language sessions are reloading.");
    const entry = this.#session(projectId);
    entry.stopIdle?.();
    entry.stopIdle = null;
    entry.listeners.add(listener);
    let release: (() => void) | null = null;
    let released = false;
    let failure: string | null = null;
    void entry.ready.then(session => {
      if (released) return;
      release = session.observe(filePath);
      session.start();
      listener();
    }, (error: unknown) => {
      failure = error instanceof Error ? error.message : "The project could not be resolved.";
      if (!released) listener();
    });
    return {
      read: (): LanguageDocumentFact => entry.session?.fact(filePath)
        ?? (failure ? { ...UNAVAILABLE, status: { phase: "failed", message: failure } } : UNAVAILABLE),
      release: () => {
        if (released) return;
        released = true;
        release?.();
        entry.listeners.delete(listener);
        if (!entry.listeners.size) this.#idle(projectId, entry);
      },
    };
  }

  async request(projectId: string, filePath: string, request: LanguageFeatureRequest, signal?: AbortSignal) {
    const entry = this.#sessions.get(projectId);
    if (!entry) throw new Error("Observe the document before asking its language session.");
    return await (await entry.ready).request(filePath, request, signal);
  }

  async restart(projectId: string, servers: boolean) {
    const entry = this.#sessions.get(projectId);
    if (!entry) return;
    const session = await entry.ready;
    if (servers) await session.restartServers();
    else await session.restart();
  }

  async dispose() {
    this.#disposed = true;
    const entries = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(entries.map(async entry => {
      entry.stopIdle?.();
      await (await entry.ready.catch(() => null))?.dispose();
    }));
  }

  #session(projectId: string) {
    let entry = this.#sessions.get(projectId);
    if (entry) return entry;
    const listeners = new Set<() => void>();
    const create = this.options.createSession ?? ((resolved, onChange) => this.#createSession(resolved, onChange));
    const created: Session = {
      session: null, listeners, stopIdle: null,
      ready: this.options.resolveProjectById(projectId).then(project => {
        const session = create(project, () => { for (const listener of listeners) listener(); });
        created.session = session;
        return session;
      }),
    };
    // A project that cannot be resolved is asked again by the next observer.
    created.ready.catch(() => { if (this.#sessions.get(projectId) === created) this.#sessions.delete(projectId); });
    this.#sessions.set(projectId, created);
    return created;
  }

  #createSession(project: ResolvedProject, onChange: () => void) {
    const paths = createProjectPaths(project);
    const copies = path.join(this.options.copiesRoot, project.id);
    return new DxlintLanguageSession({
      projectId: project.id, paths, documents: this.options.documents, onChange, log: this.options.log,
      resolveServer: () => resolveDxlintServer(paths.roots, copies),
    });
  }

  #idle(projectId: string, entry: Session) {
    const setTimer = this.options.setTimer ?? ((run, ms) => { const timer = setTimeout(run, ms); timer.unref(); return () => clearTimeout(timer); });
    entry.stopIdle = setTimer(() => {
      entry.stopIdle = null;
      if (entry.listeners.size || this.#sessions.get(projectId) !== entry) return;
      this.#sessions.delete(projectId);
      void entry.ready.then(session => session.dispose()).catch((error: unknown) =>
        this.options.log({ source: "PROJECT", subject: `dxlint ${projectId} idle stop`, status: "failed", error }));
    }, this.options.idleMs ?? IDLE_MS);
  }
}
