/*
 * Exports:
 * - LanguageDocumentSnapshot: a document's observed language facts and their freshness.
 * - WorkbenchLanguageDocument: one project file's language session handle: facts while subscribed, typed feature requests and
 *   its shared draft (upload, edit at a version, discard).
 * - default WorkbenchLanguageStore: own one handle per observed document, sharing its daemon observation between subscribers.
 */
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type {
  LanguageDocumentEditResult, LanguageDocumentFact, LanguageDocumentOpenResult, LanguageFeature, LanguageFeatureRequest,
  LanguageFeatureResponse, TextEdit,
} from "workbench-shared/workbench/language/project-language";
import type { WorkspaceSourcePhase } from "workbench-shared/workbench/workspace/workspace-observation";
import type WorkbenchWorkspaceClient from "../app/WorkbenchWorkspaceClient";
import type { WorkspaceQueryHandle } from "../app/WorkbenchWorkspaceClient";

export interface LanguageDocumentSnapshot {
  phase: WorkspaceSourcePhase;
  failure: string | null;
  fact: LanguageDocumentFact | null;
}

export interface WorkbenchLanguageDocument {
  readonly location: ProjectLocationReference;
  readonly path: string;
  getSnapshot(): LanguageDocumentSnapshot;
  /** Subscribing keeps the document open in its language session. */
  subscribe(listener: () => void): () => void;
  request<Feature extends LanguageFeature>(
    request: Extract<LanguageFeatureRequest, { feature: Feature }>, signal?: AbortSignal,
  ): Promise<LanguageFeatureResponse<Feature>>;
  /** Uploads this text as the shared draft; an existing draft wins and comes back instead. */
  open(text: string, baseMtimeMs: number | null): Promise<LanguageDocumentOpenResult>;
  /** Changes apply in order against `version`; a stale version answers with the current draft. */
  edit(version: number, changes: TextEdit[]): Promise<LanguageDocumentEditResult>;
  discard(): Promise<void>;
}

const EMPTY: LanguageDocumentSnapshot = { phase: "pending", failure: null, fact: null };

function isFeature<Feature extends LanguageFeature>(response: LanguageFeatureResponse, feature: Feature): response is LanguageFeatureResponse<Feature> {
  return response.feature === feature;
}

export default class WorkbenchLanguageStore {
  private readonly documents = new Map<string, { document: WorkbenchLanguageDocument; stop(): void }>();
  private disposed = false;

  constructor(private readonly workspace: WorkbenchWorkspaceClient) {}

  document(location: ProjectLocationReference, path: string): WorkbenchLanguageDocument {
    const key = JSON.stringify([location.daemonId, location.projectId, path]);
    const existing = this.documents.get(key);
    if (existing) return existing.document;
    const identity = { ...location };
    const daemon = this.workspace.daemon({ kind: "folder", location: identity }).projects;
    const address = { projectId: identity.projectId, path };
    const listeners = new Set<() => void>();
    let handle: WorkspaceQueryHandle<"projectLanguage"> | null = null;
    let snapshot = EMPTY;
    let stopped = false;
    const changed = () => {
      if (!handle || stopped) return;
      const next = handle.getSnapshot();
      snapshot = { phase: next.phase, failure: next.failure, fact: next.value?.data ?? snapshot.fact };
      for (const listener of listeners) listener();
    };
    const document: WorkbenchLanguageDocument = {
      location: identity, path,
      getSnapshot: () => snapshot,
      subscribe: listener => {
        if (stopped || this.disposed) return () => {};
        const notify = () => listener();
        listeners.add(notify);
        if (!handle) {
          handle = this.workspace.observe({ kind: "projectLanguage", location: identity, path }, changed);
          changed();
        }
        return () => {
          if (!listeners.delete(notify) || listeners.size) return;
          handle?.release();
          handle = null;
          snapshot = EMPTY;
          if (this.documents.get(key)?.document === document) this.documents.delete(key);
        };
      },
      request: async (request, signal) => {
        const response = await daemon.language.request({ ...address, request }, { signal });
        if (!isFeature(response, request.feature)) throw new Error("The language session answered a different request.");
        return response;
      },
      open: (text, baseMtimeMs) => daemon.documents.open({ ...address, text, baseMtimeMs }),
      edit: (version, changes) => daemon.documents.edit({ ...address, version, changes }),
      discard: async () => { await daemon.documents.discard(address); },
    };
    this.documents.set(key, { document, stop: () => {
      stopped = true;
      handle?.release();
      handle = null;
      listeners.clear();
    } });
    return document;
  }

  dispose() {
    this.disposed = true;
    for (const entry of this.documents.values()) entry.stop();
    this.documents.clear();
  }
}
