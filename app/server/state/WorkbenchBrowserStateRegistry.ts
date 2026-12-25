/*
 * Exports:
 * - WorkbenchBrowserStateRegistryOptions: browser-state storage and diagnostic seams.
 * - StoredThreadDraft: one thread's composer or questionnaire draft and the browser store holding it.
 * - default WorkbenchBrowserStateRegistry: own browser stores, shared revision-bound workspace reads, every open store's thread drafts
 *   for agents, chunked draft attachments, cloning, project
 *   adoption, forgetting removed logical projects, seed refresh, refusing browser writes of app-wide preferences, and disposal.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  isWorkbenchBrowserStateId,
  type WorkbenchProjectRemap,
  type WorkbenchClientStateIdentity,
  type WorkbenchClientStateMutation,
  type WorkbenchClientStateRecord,
  type WorkbenchClientStateResponse,
  type WorkbenchClientStateAttachmentIdentity,
  type WorkbenchGlobalPreference,
} from "workbench-shared/state/workbench-client-state";

import { projectWorkbenchClientStateRows } from "workbench-shared/state/workbench-client-state-projection";
import WorkbenchAppStateController from "./WorkbenchAppStateController.ts";
import WorkbenchAppStateRepository from "./WorkbenchAppStateRepository.ts";
import type { WorkbenchDatabaseDiagnostic } from "workbench-shared/database/workbench-database-migration";
import type { WorkbenchProjectAlias } from "workbench-shared/types";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { DraftAttachmentCompletion } from "workbench-shared/workbench/thread/draft-attachment-upload";

export interface StoredThreadDraft {
  /** Undefined for the shared store. */
  browserStateId: string | undefined;
  record: Extract<WorkbenchClientStateRecord, { kind: "composerDraft" | "questionnaireDraft" }>;
}

type WorkspaceBindings = readonly { daemonId: string; attachedLocal: boolean; aliases?: readonly WorkbenchProjectAlias[] }[];
interface WorkspaceRead {
  revision: number;
  sources: WorkspaceBindings;
  result: Promise<WorkbenchClientStateResponse>;
}

export interface WorkbenchBrowserStateRegistryOptions {
  browserStateDirectoryPath?: string;
  onDatabaseDiagnostic?: (browserStateId: string, ...args: Parameters<WorkbenchDatabaseDiagnostic>) => void;
  onDiagnostic?: (message: string) => void;
}

/** Global preferences describing the whole app, not one browser; only their app owners write them, to the shared store. */
const APP_SCOPED_GLOBAL_PREFERENCES: ReadonlySet<WorkbenchGlobalPreference["key"]> = new Set([
  "appPort", "reactDevelopmentMode", "userAway",
]);

function globalPreferenceKey(mutation: WorkbenchClientStateMutation) {
  if (mutation.action === "put") return mutation.record.kind === "globalPreference" ? mutation.record.preference.key : null;
  return mutation.identity.kind === "globalPreference" ? mutation.identity.key : null;
}

function isPortableSeedMutation(mutation: WorkbenchClientStateMutation) {
  const kind = mutation.action === "put" ? mutation.record.kind : mutation.identity.kind;
  return kind !== "composerDraft" && kind !== "fileDraft" && kind !== "lastProjectSelection"
    && kind !== "questionnaireDraft";
}

async function removeFailedClone(filePath: string, cause: unknown) {
  try {
    await fs.unlink(filePath);
  } catch (cleanupError) {
    if ((cleanupError as NodeJS.ErrnoException).code === "ENOENT") throw cause;
    throw new AggregateError([cause, cleanupError], "Browser state clone and cleanup both failed.", { cause: cleanupError });
  }
  throw cause;
}

function withDaemonRegistrationId<
  Value extends WorkbenchClientStateIdentity | WorkbenchClientStateRecord,
>(value: Value, daemonRegistrationId: string): Value {
  return "daemonRegistrationId" in value
    ? { ...value, daemonRegistrationId }
    : value;
}

function sharedSeedMutation(
  mutation: WorkbenchClientStateMutation,
  daemonRegistrationId: string,
): WorkbenchClientStateMutation {
  return mutation.action === "put"
    ? {
      action: "put",
      record: withDaemonRegistrationId(mutation.record, daemonRegistrationId),
    }
    : {
      action: "delete",
      identity: withDaemonRegistrationId(mutation.identity, daemonRegistrationId),
    };
}

class BrowserStateRetiredError extends Error {
  constructor() { super("Workbench browser state registry is closed."); }
}

export default class WorkbenchBrowserStateRegistry {
  readonly #sharedController: WorkbenchAppStateController;
  #sharedDaemonRegistrationId: string | null = null;
  readonly #sharedRepository: WorkbenchAppStateRepository;
  readonly #browserStateDirectoryPath: string | null;
  readonly #onDiagnostic: (message: string) => void;
  readonly #onDatabaseDiagnostic: WorkbenchBrowserStateRegistryOptions["onDatabaseDiagnostic"];
  readonly #controllers = new Map<string, WorkbenchAppStateController>();
  readonly #openingControllers = new Map<string, Promise<WorkbenchAppStateController>>();
  readonly #listeners = new Map<string, Set<(revision: number) => void>>();
  readonly #workspaceReads = new Map<WorkbenchAppStateController, WorkspaceRead>();
  /** Every logical project that still exists; stores forget the rest when told and again when they next open. */
  #liveLogicalProjects: ReadonlySet<string> | null = null;
  #seedQueue = Promise.resolve();
  #disposed = false;

  constructor(
    sharedRepository: WorkbenchAppStateRepository,
    options: WorkbenchBrowserStateRegistryOptions = {},
  ) {
    this.#sharedRepository = sharedRepository;
    this.#sharedController = new WorkbenchAppStateController(sharedRepository);
    this.#browserStateDirectoryPath = options.browserStateDirectoryPath
      ? path.resolve(options.browserStateDirectoryPath)
      : sharedRepository.databasePath
        ? path.join(path.dirname(sharedRepository.databasePath), "browser-state")
        : null;
    this.#onDiagnostic = options.onDiagnostic ?? (() => {});
    this.#onDatabaseDiagnostic = options.onDatabaseDiagnostic;
  }

  start() {
    if (this.#sharedDaemonRegistrationId) throw new Error("Workbench browser state registry has already started.");
    this.#sharedDaemonRegistrationId = this.#sharedRepository.daemonRegistrationId;
  }

  get daemonRegistrationId() {
    return this.#sharedController.daemonRegistrationId;
  }

  read(sinceRevision?: number) {
    return this.#sharedController.read(sinceRevision);
  }

  subscribeBrowser(browserStateId: string | undefined, listener: (revision: number) => void) {
    if (browserStateId && !isWorkbenchBrowserStateId(browserStateId)) {
      throw new Error("Workbench browser state ID is invalid.");
    }
    if (this.#disposed) throw new Error("Workbench browser state registry is closed.");
    const key = browserStateId ?? "shared";
    const listeners = this.#listeners.get(key) ?? new Set<(revision: number) => void>();
    listeners.add(listener);
    this.#listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#listeners.delete(key);
    };
  }

  readGlobalPreference<TKey extends Parameters<WorkbenchAppStateController["readGlobalPreference"]>[0]>(
    key: TKey,
  ) {
    return this.#sharedController.readGlobalPreference(key);
  }

  mutate(mutation: WorkbenchClientStateMutation) {
    return this.#sharedController.mutate(mutation).then(response => {
      this.#notifyBrowser(undefined, response.revision);
      return response;
    });
  }

  async readBrowser(browserStateId: string | undefined, sinceRevision?: number, attachmentsAsUrls = false) {
    const controller = await this.#controllerFor(browserStateId);
    return controller.read(sinceRevision, {
      attachmentsAsUrls, browserStateId: browserStateId ?? "shared",
    });
  }

  async readWorkspaceBrowser(
    browserStateId: string | undefined,
    sources: WorkspaceBindings,
  ) {
    const controller = await this.#controllerFor(browserStateId);
    const revision = controller.revision;
    const previous = this.#workspaceReads.get(controller);
    if (previous?.revision === revision && areDeeplyEqual(previous.sources, sources)) return previous.result;
    const bindings = structuredClone(sources);
    const read: WorkspaceRead = {
      revision,
      sources: bindings,
      result: this.#readWorkspaceBrowser(browserStateId, controller, bindings).then(response => {
        read.revision = response.revision;
        return response;
      }, error => {
        if (this.#workspaceReads.get(controller) === read) this.#workspaceReads.delete(controller);
        throw error;
      }),
    };
    this.#workspaceReads.set(controller, read);
    return read.result;
  }

  async #readWorkspaceBrowser(
    browserStateId: string | undefined,
    controller: WorkbenchAppStateController,
    sources: WorkspaceBindings,
  ) {
    if (controller !== this.#sharedController) {
      const before = this.#sharedController.revision;
      const attached = sources.filter(source => source.attachedLocal);
      if (attached.length) {
        const shared = await this.#sharedController.bindDaemons(attached);
        for (const source of attached) {
          const registration = shared.registrations?.find(item => item.daemonId === source.daemonId);
          if (registration && source.aliases?.length) await this.#sharedController.remapProjects({
            daemonRegistrationId: registration.id, aliases: [...source.aliases],
          });
        }
        if (this.#sharedController.revision !== before) this.#notifyBrowser(undefined, this.#sharedController.revision);
      }
    }
    const before = controller.revision;
    const bound = await controller.bindDaemons(sources);
    for (const source of sources) {
      const registration = bound.registrations?.find(item => item.daemonId === source.daemonId);
      if (registration && source.aliases?.length) await controller.remapProjects({
        daemonRegistrationId: registration.id, aliases: [...source.aliases],
      });
    }
    const response = controller.read(undefined, {
      attachmentsAsUrls: true, browserStateId: browserStateId ?? "shared",
    });
    if (this.#disposed) throw new BrowserStateRetiredError();
    if (response.revision !== before) this.#notifyBrowser(browserStateId, response.revision);
    return response;
  }

  async mutateBrowser(browserStateId: string | undefined, mutation: WorkbenchClientStateMutation, attachmentsAsUrls = false) {
    const key = globalPreferenceKey(mutation);
    if (key && APP_SCOPED_GLOBAL_PREFERENCES.has(key)) {
      throw new Error(`The ${key} preference is app-wide; browsers change it through its app owner.`);
    }
    const controller = await this.#controllerFor(browserStateId);
    const response = await controller.mutate(mutation, {
      attachmentsAsUrls, browserStateId: browserStateId ?? "shared",
    });
    this.#notifyBrowser(browserStateId, response.revision);
    const registrationId = mutation.action === "put"
      ? "daemonRegistrationId" in mutation.record ? mutation.record.daemonRegistrationId : null
      : "daemonRegistrationId" in mutation.identity ? mutation.identity.daemonRegistrationId : null;
    if (browserStateId && isPortableSeedMutation(mutation)
      && (registrationId === null || registrationId === controller.daemonRegistrationId)) {
      this.#enqueueSeedMutation(mutation);
    }
    return response;
  }

  /**
   * Every composer and questionnaire draft for `threadIds` on `daemonId`, from the shared store and each browser store opened since
   * the app started, with the store holding it.
   */
  async readThreadDrafts(daemonId: string, threadIds: ReadonlySet<string>): Promise<StoredThreadDraft[]> {
    if (this.#disposed) throw new BrowserStateRetiredError();
    await this.#seedQueue;
    const stores = [[undefined, this.#sharedController] as const, ...this.#controllers.entries()];
    return stores.flatMap(([browserStateId, controller]) => {
      const rows = controller.read(undefined, { attachmentsAsUrls: true, browserStateId: browserStateId ?? "shared" }, { bindings: false }).rows;
      return projectWorkbenchClientStateRows(rows).flatMap((change): StoredThreadDraft[] => {
        if (change.change !== "upsert") return [];
        const { record } = change;
        if (record.kind !== "composerDraft" && record.kind !== "questionnaireDraft") return [];
        if (!threadIds.has(record.threadId) || controller.daemonIdFor(record.daemonRegistrationId) !== daemonId) return [];
        return [{ browserStateId, record }];
      });
    });
  }

  async readBrowserAttachment(browserStateId: string | undefined,
    identity: WorkbenchClientStateAttachmentIdentity, attachmentId: string) {
    const controller = await this.#controllerFor(browserStateId);
    return controller.readAttachment(identity, attachmentId);
  }

  async readBrowserDaemonId(browserStateId: string | undefined, daemonRegistrationId: string) {
    const controller = await this.#controllerFor(browserStateId);
    return controller.daemonIdFor(daemonRegistrationId);
  }

  async putBrowserAttachmentChunk(browserStateId: string | undefined,
    identity: WorkbenchClientStateAttachmentIdentity, attachmentId: string, index: number, content: Uint8Array) {
    const controller = await this.#controllerFor(browserStateId);
    await controller.putAttachmentChunk(identity, attachmentId, index, content);
  }

  async completeBrowserAttachment(browserStateId: string | undefined,
    identity: WorkbenchClientStateAttachmentIdentity, attachmentId: string, completion: DraftAttachmentCompletion) {
    const controller = await this.#controllerFor(browserStateId);
    const response = await controller.completeAttachment(identity, attachmentId, completion, {
      attachmentsAsUrls: true, browserStateId: browserStateId ?? "shared",
    });
    this.#notifyBrowser(browserStateId, response.revision);
    return response;
  }

  async registerBrowserDaemon(browserStateId: string | undefined, daemonId: string, attachedLocal: boolean) {
    const selected = await this.#controllerFor(browserStateId);
    if (attachedLocal && selected !== this.#sharedController) {
      await this.#sharedController.registerDaemon(daemonId, true);
      this.#notifyBrowser(undefined, this.#sharedController.revision);
    }
    const registration = await selected.registerDaemon(daemonId, attachedLocal);
    this.#notifyBrowser(browserStateId, selected.revision);
    return registration;
  }

  async remapBrowserProjects(browserStateId: string | undefined, request: WorkbenchProjectRemap) {
    const selected = await this.#controllerFor(browserStateId);
    if (request.daemonRegistrationId !== selected.daemonRegistrationId) {
      if (!selected.read().registrations?.some(item => item.id === request.daemonRegistrationId)) {
        throw new Error("Project remap belongs to another daemon registration.");
      }
      const result = await selected.remapProjects(request);
      this.#notifyBrowser(browserStateId, result.revision);
      return result;
    }
    const operation = this.#seedQueue.then(async () => {
      if (this.#disposed) throw new Error("Workbench browser state registry is closed.");
      const shared = await this.#sharedController.remapProjects({
        ...request, daemonRegistrationId: this.daemonRegistrationId,
      });
      this.#notifyBrowser(undefined, shared.revision);
      const controllers = [...this.#controllers.entries()];
      const results = await Promise.allSettled(controllers.map(([, controller]) =>
        controller.remapProjects({ ...request, daemonRegistrationId: controller.daemonRegistrationId })));
      results.forEach((result, index) => {
        if (result.status === "fulfilled") this.#notifyBrowser(controllers[index]![0], result.value.revision);
      });
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Project adoption failed in a browser state store.");
      return selected.read();
    });
    this.#seedQueue = operation.then(() => undefined, () => undefined);
    return await operation;
  }

  /** Forget state keyed to logical projects outside `live` in the shared store and every open browser store. */
  async forgetLogicalProjects(live: ReadonlySet<string>) {
    const previous = this.#liveLogicalProjects;
    if (previous && previous.size === live.size && [...live].every(id => previous.has(id))) return;
    const known = new Set(live);
    this.#liveLogicalProjects = known;
    const operation = this.#seedQueue.then(async () => {
      if (this.#disposed) throw new BrowserStateRetiredError();
      const stores = [[undefined, this.#sharedController] as const, ...this.#controllers.entries()];
      const results = await Promise.allSettled(stores.map(async ([browserStateId, controller]) => {
        const before = controller.revision;
        const revision = await controller.forgetLogicalProjects(known);
        if (revision !== before) this.#notifyBrowser(browserStateId, revision);
      }));
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Forgetting removed projects failed in a browser state store.");
    });
    this.#seedQueue = operation.then(() => undefined, () => undefined);
    try {
      await operation;
    } catch (error) {
      // A later identical set must retry rather than be skipped as already applied.
      if (this.#liveLogicalProjects === known) this.#liveLogicalProjects = null;
      throw error;
    }
  }

  async close() {
    this.#disposed = true;
    this.#workspaceReads.clear();
    const failures = (await Promise.allSettled(this.#openingControllers.values()))
      .flatMap((result) => result.status === "rejected" && !(result.reason instanceof BrowserStateRetiredError) ? [result.reason] : []);
    await this.#seedQueue;
    for (const controller of this.#controllers.values()) {
      try {
        await controller.close();
      } catch (error) {
        failures.push(error);
      }
    }
    this.#controllers.clear();
    this.#listeners.clear();
    if (failures.length) throw new AggregateError(failures, "Workbench browser state disposal failed.");
  }

  async #controllerFor(browserStateId: string | undefined) {
    if (this.#disposed) throw new BrowserStateRetiredError();
    await this.#seedQueue;
    if (!browserStateId) return this.#sharedController;
    if (!isWorkbenchBrowserStateId(browserStateId)) throw new Error("Workbench browser state ID is invalid.");
    if (this.#disposed) throw new BrowserStateRetiredError();
    const existing = this.#controllers.get(browserStateId);
    if (existing) return existing;
    const opening = this.#openingControllers.get(browserStateId);
    if (opening) return await opening;
    const operation = this.#openController(browserStateId);
    this.#openingControllers.set(browserStateId, operation);
    try {
      return await operation;
    } finally {
      this.#openingControllers.delete(browserStateId);
    }
  }

  async #openController(browserStateId: string) {
    await this.#seedQueue;
    if (this.#disposed) throw new BrowserStateRetiredError();
    const browserStateDirectoryPath = this.#browserStateDirectoryPath;
    if (!browserStateDirectoryPath) throw new Error("Workbench browser state storage is unavailable.");
    await fs.mkdir(browserStateDirectoryPath, { recursive: true });
    const databasePath = path.join(browserStateDirectoryPath, `${browserStateId}.sqlite3`);
    try {
      await fs.access(databasePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const temporaryPath = path.join(
        browserStateDirectoryPath,
        `.${browserStateId}.${randomUUID()}.sqlite3.tmp`,
      );
      try {
        await this.#sharedRepository.backupTo(temporaryPath);
        await fs.rename(temporaryPath, databasePath);
      } catch (cloneError) {
        try {
          await fs.access(databasePath);
          try {
            await fs.unlink(temporaryPath);
          } catch (cleanupError) {
            if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
              throw new AggregateError([cloneError, cleanupError], "Concurrent browser state clone cleanup failed.", { cause: cleanupError });
            }
          }
        } catch (targetError) {
          if (targetError instanceof AggregateError) throw targetError;
          await removeFailedClone(temporaryPath, cloneError);
        }
      }
    }
    const onDatabaseDiagnostic = this.#onDatabaseDiagnostic;
    const repository = new WorkbenchAppStateRepository({
      databasePath,
      ...(onDatabaseDiagnostic
        ? { diagnostic: (level, message) => onDatabaseDiagnostic(browserStateId, level, message) }
        : {}),
    });
    const controller = new WorkbenchAppStateController(repository);
    await controller.start();
    try {
      await this.#adoptProjectAliases(controller);
    } catch (error) {
      await controller.close();
      throw error;
    }
    this.#controllers.set(browserStateId, controller);
    return controller;
  }

  async #adoptProjectAliases(controller: WorkbenchAppStateController) {
    // An opening store can overlap a remap. Join the current seed boundary before
    // exposing it, then repeat only if that boundary changed while adopting.
    let boundary: Promise<void>;
    do {
      boundary = this.#seedQueue;
      await boundary;
      if (this.#disposed) throw new BrowserStateRetiredError();
      await controller.remapProjects({
        daemonRegistrationId: controller.daemonRegistrationId,
        aliases: this.#sharedController.readProjectAliases(),
      });
      if (this.#liveLogicalProjects) await controller.forgetLogicalProjects(this.#liveLogicalProjects);
    } while (boundary !== this.#seedQueue);
    return controller;
  }

  #notifyBrowser(browserStateId: string | undefined, revision: number) {
    for (const listener of this.#listeners.get(browserStateId ?? "shared") ?? []) {
      try { listener(revision); }
      catch (error) {
        const message = error instanceof Error ? error.message : "Unknown listener failure.";
        this.#onDiagnostic(`browser state notice failed: ${message.slice(0, 500)}`);
      }
    }
  }

  #enqueueSeedMutation(mutation: WorkbenchClientStateMutation) {
    const daemonRegistrationId = this.#sharedDaemonRegistrationId;
    if (!daemonRegistrationId) throw new Error("Workbench browser state registry is not ready.");
    const seedMutation = sharedSeedMutation(mutation, daemonRegistrationId);
    const operation = this.#seedQueue.then(async () => {
      try {
        const response = await this.#sharedController.mutate(seedMutation);
        this.#notifyBrowser(undefined, response.revision);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#onDiagnostic(`browser state seed refresh failed: ${message.slice(0, 500)}`);
      }
    });
    this.#seedQueue = operation;
  }
}
