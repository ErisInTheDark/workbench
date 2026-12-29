/*
 * Exports:
 * - DraftAttachmentContent: a saved draft attachment's kind, type, name, size and chunked content.
 * - default WorkbenchAppStateController: own app-state bootstrap, schema capability, revision reads, serialized domain
 *   mutations, chunked draft attachment content, and forgetting state keyed to logical projects that no longer exist.
 */
import {
  type WorkbenchProjectRemap,
  type WorkbenchClientStateIdentity,
  type WorkbenchClientStateMutation,
  type WorkbenchClientStateRecord,
  type WorkbenchClientStateResponse,
  type WorkbenchClientStateRows,
  type WorkbenchClientStateAttachmentIdentity,
  type WorkbenchGlobalPreference,
  type WorkbenchLogicalProjectPreference,
  type WorkbenchSidebarPreference,
} from "workbench-shared/state/workbench-client-state";
import { workbenchClientStateAttachmentUrl } from "workbench-shared/state/workbench-client-state";
import type { WorkbenchThreadComposerAttachmentDraft } from "workbench-shared/types";
import {
  DRAFT_ATTACHMENT_CHUNK_BYTES, DRAFT_ATTACHMENT_MAX_CHUNKS, DRAFT_IMAGE_MAX_BYTES, type DraftAttachmentCompletion,
} from "workbench-shared/workbench/thread/draft-attachment-upload";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { projectWorkbenchClientStateRows, workbenchClientStateRecordIdentity as recordIdentity } from "workbench-shared/state/workbench-client-state-projection";
import {
  deleteRows,
  insertRow,
  selectRows,
  updateRows,
  upsertRow,
  type WorkbenchDatabaseMutation,
} from "workbench-shared/database/workbench-database-statements";

import WorkbenchAppStateRepository from "./WorkbenchAppStateRepository.ts";
import {
  APP_STATE_STORED_ATTACHMENT_URL as STORED, appStateClientTables, appStateTables,
} from "workbench-shared/state/workbench-app-state-schema";

/** List-valued preferences (`markTags`, `threadDetailsHidden`) store no scalar; their rows own child tables instead. */
type ScalarPreference = WorkbenchGlobalPreference | WorkbenchLogicalProjectPreference | WorkbenchSidebarPreference;
type BrowserProjection = { browserStateId: string; attachmentsAsUrls: boolean };
const INLINE_IMAGE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/u;
const ATTACHMENT_URL_PREFIX = "/api/workbench-client-state/attachment?";

export interface DraftAttachmentContent {
  kind: "image" | "file";
  mediaType: string;
  /** A file's own name; images have none. */
  name: string | null;
  bytes: number;
  chunks(): Iterable<Uint8Array>;
}

interface DraftAttachmentRow {
  id: string;
  url: string;
  position: number;
  kind: "image" | "file" | "projectFile";
  media_type: string | null;
  file_name: string | null;
  file_path: string | null;
  bytes: number | null;
}

/** One draft's attachment rows and content chunks, whichever draft family owns them. */
interface DraftAttachmentStore {
  live(): boolean;
  rows(): DraftAttachmentRow[];
  chunk(attachmentId: string, index: number): Uint8Array | null;
  putChunk(attachmentId: string, index: number, content: Uint8Array): WorkbenchDatabaseMutation;
  /** Every chunk of one attachment, or of the whole draft. */
  deleteChunks(attachmentId?: string): WorkbenchDatabaseMutation;
  put(row: DraftAttachmentRow): WorkbenchDatabaseMutation;
  move(attachmentId: string, position: number): WorkbenchDatabaseMutation;
  /** One attachment row, or every row of the draft. */
  remove(attachmentId?: string): WorkbenchDatabaseMutation;
  touch(revision: number): WorkbenchDatabaseMutation;
  /** Moves every row and chunk to the same draft under another project id; that draft must already exist. */
  reown(projectId: string): WorkbenchDatabaseMutation[];
}

const ATTACHMENT_COLUMNS = ["url", "position", "kind", "media_type", "file_name", "file_path", "bytes"] as const;
type GlobalPreferenceForKey<TKey extends WorkbenchGlobalPreference["key"]> = Extract<
  WorkbenchGlobalPreference,
  { key: TKey }
>;

/** A list-valued global preference's child rows, replaced whole on every write. */
function globalListInserts(preference: WorkbenchGlobalPreference): WorkbenchDatabaseMutation[] {
  if (preference.key === "markTags") return preference.value.map((tag, position) => insertRow(appStateTables.globalMarkTags, {
    color: tag.color, name: tag.name, owner_deleted: 0, owner_key: "markTags", position,
  }));
  if (preference.key === "threadDetailsHidden") return preference.value.map(({ detail, status, surface }) =>
    insertRow(appStateTables.globalThreadHiddenDetails, { detail, owner_deleted: 0, owner_key: "threadDetailsHidden", status, surface }));
  return [];
}

function clearGlobalList(key: WorkbenchGlobalPreference["key"]): WorkbenchDatabaseMutation[] {
  if (key === "markTags") return [deleteRows(appStateTables.globalMarkTags, { owner_key: key })];
  if (key === "threadDetailsHidden") return [deleteRows(appStateTables.globalThreadHiddenDetails, { owner_key: key })];
  return [];
}

function scalarColumns(preference: ScalarPreference) {
  return {
    boolean_value: typeof preference.value === "boolean" ? Number(preference.value) as 0 | 1 : null,
    // Font sizes use hundredths of a rem in the STRICT integer storage slot.
    integer_value: typeof preference.value === "number"
      ? preference.key === "editorFontSize" ? Math.round(preference.value * 100) : preference.value
      : null,
    text_value: typeof preference.value === "string" ? preference.value : null,
  };
}

export default class WorkbenchAppStateController {
  readonly #repository: WorkbenchAppStateRepository;
  #mutationQueue = Promise.resolve();

  constructor(repository = new WorkbenchAppStateRepository()) {
    this.#repository = repository;
  }

  get daemonRegistrationId() {
    return this.#repository.daemonRegistrationId;
  }

  start() {
    return this.#repository.start();
  }

  close() {
    return this.#repository.close();
  }

  read(sinceRevision?: number, projection?: BrowserProjection, { bindings = true } = {}): WorkbenchClientStateResponse {
    const version = this.#repository.currentVersion();
    const canUseDelta = sinceRevision !== undefined
      && sinceRevision >= version.oldestAvailableRevision
      && sinceRevision <= version.revision;
    return {
      ...(projection?.attachmentsAsUrls ? { attachmentsAsUrls: true } : {}),
      daemonRegistrationId: this.daemonRegistrationId,
      ...(bindings ? {
        registrations: this.#repository.readDaemonRegistrations(),
        projectAliases: this.#repository.readDaemonRegistrations().map(registration => ({
          daemonRegistrationId: registration.id,
          aliases: this.#repository.readProjectAliases(registration.id),
        })),
      } : {}),
      kind: canUseDelta ? "delta" : "snapshot",
      rows: this.#readRows(canUseDelta ? sinceRevision : -1, projection),
      ...version,
    };
  }

  readGlobalPreference<TKey extends WorkbenchGlobalPreference["key"]>(
    key: TKey,
  ): GlobalPreferenceForKey<TKey>["value"] | null;
  readGlobalPreference(
    key: WorkbenchGlobalPreference["key"],
  ): WorkbenchGlobalPreference["value"] | null {
    // Keep scalar preference reads from expanding stored draft images.
    const rows = this.#readRows(this.#repository.currentVersion().revision);
    rows.globalPreferences = this.#repository.query(selectRows(appStateClientTables.globalPreferences, {
      where: { key }, limit: 1,
    }));
    if (key === "markTags") rows.globalMarkTags = this.#repository.query(selectRows(appStateClientTables.globalMarkTags));
    if (key === "threadDetailsHidden") {
      rows.globalThreadHiddenDetails = this.#repository.query(selectRows(appStateClientTables.globalThreadHiddenDetails));
    }
    for (const change of projectWorkbenchClientStateRows(rows)) {
      if (
        change.change === "upsert"
        && change.record.kind === "globalPreference"
        && change.record.preference.key === key
      ) {
        return change.record.preference.value;
      }
    }
    return null;
  }

  mutate(mutation: WorkbenchClientStateMutation, projection?: BrowserProjection) {
    const operation = this.#mutationQueue.then(() => {
      const canonical = mutation.action === "put"
        ? { ...mutation, record: this.#canonicalProject(mutation.record) }
        : { ...mutation, identity: this.#canonicalProject(mutation.identity) };
      const revision = this.#repository.commit((nextRevision) => this.#buildMutation(canonical, nextRevision));
      // Record mutations never change daemon bindings; omitting them keeps each acknowledgement to the written rows.
      return this.read(revision - 1, projection, { bindings: false });
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  get revision() {
    return this.#repository.currentVersion().revision;
  }

  bindDaemons(
    sources: readonly { daemonId: string; attachedLocal: boolean }[],
    projection?: BrowserProjection,
  ) {
    const operation = this.#mutationQueue.then(() => {
      for (const source of sources) this.#repository.registerDaemon(source.daemonId, source.attachedLocal);
      return this.read(undefined, projection);
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  /** A saved attachment's content; null for a project file pointer or an attachment that is gone. */
  readAttachment(identity: WorkbenchClientStateAttachmentIdentity, attachmentId: string): DraftAttachmentContent | null {
    const store = this.#attachments(this.#canonicalProject(identity));
    const row = store.rows().find(item => item.id === attachmentId);
    if (!row || row.kind === "projectFile") return null;
    if (row.url !== STORED) {
      const inline = INLINE_IMAGE.exec(row.url);
      if (!inline) return null;
      const content = Buffer.from(inline[2], "base64");
      return { kind: "image", mediaType: inline[1], name: null, bytes: content.length, chunks: () => [content] };
    }
    if (row.media_type === null || row.bytes === null) throw new Error("Saved draft attachment metadata is missing.");
    return {
      kind: row.kind, mediaType: row.media_type, name: row.file_name, bytes: row.bytes,
      *chunks() {
        for (let index = 0; ; index += 1) {
          const chunk = store.chunk(attachmentId, index);
          if (!chunk) return;
          yield chunk;
        }
      },
    };
  }

  /** Chunks precede their attachment row and carry no revision; only completion makes the attachment visible. */
  putAttachmentChunk(identity: WorkbenchClientStateAttachmentIdentity, attachmentId: string, index: number, content: Uint8Array) {
    if (!Number.isInteger(index) || index < 0 || index >= DRAFT_ATTACHMENT_MAX_CHUNKS
      || !content.length || content.length > DRAFT_ATTACHMENT_CHUNK_BYTES) throw new Error("Attachment chunk is invalid.");
    const operation = this.#mutationQueue.then(() => {
      const store = this.#attachments(this.#canonicalProject(identity));
      if (!store.live()) throw new Error("The attachment's draft is unavailable.");
      if (store.rows().some(row => row.id === attachmentId && row.url === STORED)) throw new Error("Attachment is already complete.");
      this.#repository.executeTransaction([store.putChunk(attachmentId, index, content)]);
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  completeAttachment(
    identity: WorkbenchClientStateAttachmentIdentity,
    attachmentId: string,
    completion: DraftAttachmentCompletion,
    projection?: BrowserProjection,
  ) {
    const operation = this.#mutationQueue.then(() => {
      const store = this.#attachments(this.#canonicalProject(identity));
      if (!store.live()) throw new Error("The attachment's draft is unavailable.");
      const rows = store.rows();
      // A retried completion finds its own stored row; an inline image of the same id is replaced in place.
      const existing = rows.find(row => row.id === attachmentId);
      if (existing?.url === STORED) {
        if (existing.kind !== completion.kind) throw new Error("Attachment is already complete.");
        return this.read(this.revision, projection);
      }
      if (existing && (existing.kind !== "image" || completion.kind !== "image")) throw new Error("Attachment is already complete.");
      const digest = createHash("sha256");
      let bytes = 0;
      for (let index = 0; index < completion.count; index += 1) {
        const chunk = store.chunk(attachmentId, index);
        if (!chunk) throw new Error("Attachment transfer is incomplete.");
        digest.update(chunk);
        bytes += chunk.length;
      }
      if (store.chunk(attachmentId, completion.count)) throw new Error("Attachment transfer has extra content.");
      if (completion.kind === "image" && bytes > DRAFT_IMAGE_MAX_BYTES) throw new Error("Draft image exceeds its size limit.");
      if (completion.hash && digest.digest("hex") !== completion.hash) {
        throw new Error("Attachment content does not match its expected digest.");
      }
      const revision = this.#repository.commit(nextRevision => [
        store.put({
          id: attachmentId, url: STORED, position: existing?.position ?? Math.max(-1, ...rows.map(row => row.position)) + 1,
          kind: completion.kind, media_type: completion.mediaType,
          file_name: completion.kind === "file" ? completion.name : null, file_path: null, bytes,
        }),
        store.touch(nextRevision),
      ]);
      return this.read(revision - 1, projection);
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #attachments(identity: WorkbenchClientStateAttachmentIdentity): DraftAttachmentStore {
    const repository = this.#repository;
    const owner = {
      daemon_registration_id: identity.daemonRegistrationId,
      project_id: identity.projectId,
      thread_id: identity.threadId,
    };
    const columns = (row: DraftAttachmentRow) => ({
      url: row.url, position: row.position, kind: row.kind, media_type: row.media_type,
      file_name: row.file_name, file_path: row.file_path, bytes: row.bytes,
    });
    if (identity.kind === "composerDraft") {
      const drafts = appStateTables.composerDrafts;
      const attachments = appStateTables.composerDraftAttachments;
      const chunks = appStateTables.composerDraftAttachmentChunks;
      return {
        live: () => repository.query(selectRows(drafts, { where: owner, limit: 1 }))[0]?.deleted === 0,
        rows: () => repository.query(selectRows(attachments, { where: owner })),
        chunk: (attachmentId, index) => repository.query(selectRows(chunks, {
          where: { ...owner, attachment_id: attachmentId, chunk_index: index }, limit: 1,
        }))[0]?.content ?? null,
        putChunk: (attachmentId, index, content) => upsertRow(chunks, {
          ...owner, owner_deleted: 0, attachment_id: attachmentId, chunk_index: index, content,
        }, { conflictColumns: ["daemon_registration_id", "project_id", "thread_id", "attachment_id", "chunk_index"],
          updateColumns: ["content"] }),
        deleteChunks: attachmentId => deleteRows(chunks, { ...owner, ...(attachmentId ? { attachment_id: attachmentId } : {}) }),
        put: row => upsertRow(attachments, { ...owner, owner_deleted: 0, id: row.id, ...columns(row) },
          { conflictColumns: ["daemon_registration_id", "project_id", "thread_id", "id"], updateColumns: ATTACHMENT_COLUMNS }),
        move: (attachmentId, position) => updateRows(attachments, { position }, { ...owner, id: attachmentId }),
        remove: attachmentId => deleteRows(attachments, { ...owner, ...(attachmentId ? { id: attachmentId } : {}) }),
        touch: revision => updateRows(drafts, { revision }, owner),
        reown: projectId => [
          updateRows(attachments, { project_id: projectId }, owner),
          updateRows(chunks, { project_id: projectId }, owner),
        ],
      };
    }
    const questionnaire = { ...owner, request_key: identity.requestKey };
    const drafts = appStateTables.questionnaireDrafts;
    const attachments = appStateTables.questionnaireDraftAttachments;
    const chunks = appStateTables.questionnaireDraftAttachmentChunks;
    return {
      live: () => repository.query(selectRows(drafts, { where: questionnaire, limit: 1 }))[0]?.deleted === 0,
      rows: () => repository.query(selectRows(attachments, { where: questionnaire }))
        .map(({ key, ...row }) => ({ ...row, id: key })),
      chunk: (attachmentId, index) => repository.query(selectRows(chunks, {
        where: { ...questionnaire, attachment_id: attachmentId, chunk_index: index }, limit: 1,
      }))[0]?.content ?? null,
      putChunk: (attachmentId, index, content) => upsertRow(chunks, {
        ...questionnaire, owner_deleted: 0, attachment_id: attachmentId, chunk_index: index, content,
      }, { conflictColumns: ["daemon_registration_id", "project_id", "thread_id", "request_key", "attachment_id", "chunk_index"],
        updateColumns: ["content"] }),
      deleteChunks: attachmentId => deleteRows(chunks, { ...questionnaire, ...(attachmentId ? { attachment_id: attachmentId } : {}) }),
      put: row => upsertRow(attachments, { ...questionnaire, owner_deleted: 0, key: row.id, ...columns(row) },
        { conflictColumns: ["daemon_registration_id", "project_id", "thread_id", "request_key", "key"], updateColumns: ATTACHMENT_COLUMNS }),
      move: (attachmentId, position) => updateRows(attachments, { position }, { ...questionnaire, key: attachmentId }),
      remove: attachmentId => deleteRows(attachments, { ...questionnaire, ...(attachmentId ? { key: attachmentId } : {}) }),
      touch: revision => updateRows(drafts, { revision }, questionnaire),
      reown: projectId => [
        updateRows(attachments, { project_id: projectId }, questionnaire),
        updateRows(chunks, { project_id: projectId }, questionnaire),
      ],
    };
  }

  /** A browser projection reads saved content by URL; any other read inlines images, never files. */
  #attachmentUrl(identity: WorkbenchClientStateAttachmentIdentity, row: DraftAttachmentRow, projection?: BrowserProjection) {
    const stored = row.url === STORED;
    if (row.kind === "projectFile") return row.url;
    if (projection?.attachmentsAsUrls && (stored || INLINE_IMAGE.test(row.url))) {
      return workbenchClientStateAttachmentUrl(projection.browserStateId, identity, row.id);
    }
    if (!stored || row.kind !== "image") return row.url;
    const image = this.readAttachment(identity, row.id);
    if (!image) throw new Error("Saved draft image content is missing.");
    return `data:${image.mediaType};base64,${Buffer.concat([...image.chunks()]).toString("base64")}`;
  }

  /** Saved content is uploaded before a put names it; a put only orders, removes, or adds inline images and project files. */
  #replaceAttachments(store: DraftAttachmentStore, attachments: readonly WorkbenchThreadComposerAttachmentDraft[]) {
    const existing = store.rows();
    const next = new Map(attachments.map(item => [item.id, item]));
    const mutations: WorkbenchDatabaseMutation[] = [];
    for (const row of existing) {
      if (next.has(row.id)) continue;
      mutations.push(store.deleteChunks(row.id), store.remove(row.id));
    }
    for (const [position, attachment] of [...next.values()].entries()) {
      const current = existing.find(row => row.id === attachment.id);
      if (attachment.kind === "projectFile") {
        if (current?.url === STORED) mutations.push(store.deleteChunks(attachment.id));
        mutations.push(store.put({
          id: attachment.id, url: "", position, kind: "projectFile", media_type: null,
          file_name: attachment.name, file_path: attachment.path, bytes: attachment.bytes,
        }));
        continue;
      }
      if (current && current.position !== position) mutations.push(store.move(attachment.id, position));
      if (attachment.url === STORED || attachment.url.startsWith(ATTACHMENT_URL_PREFIX)) {
        if (!current) throw new Error("The saved draft attachment is unavailable.");
        continue;
      }
      if (attachment.kind === "file") throw new Error("A draft file must be uploaded before it is saved.");
      if (current?.url === attachment.url) continue;
      if (current?.url === STORED) mutations.push(store.deleteChunks(attachment.id));
      mutations.push(store.put({
        id: attachment.id, url: attachment.url, position, kind: "image",
        media_type: null, file_name: null, file_path: null, bytes: null,
      }));
    }
    return mutations;
  }

  /** The durable daemon a registration is bound to; null until it is. */
  daemonIdFor(daemonRegistrationId: string) {
    return this.#repository.readDaemonRegistrations().find(registration => registration.id === daemonRegistrationId)?.daemonId ?? null;
  }

  readProjectAliases() {
    return this.#repository.readProjectAliases();
  }

  registerDaemon(daemonId: string, attachedLocal: boolean) {
    const operation = this.#mutationQueue.then(() => {
      const registrationId = this.#repository.registerDaemon(daemonId, attachedLocal);
      return { registrationId, state: this.read() };
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  remapProjects(request: WorkbenchProjectRemap) {
    const operation = this.#mutationQueue.then(() => {
      const revision = this.#repository.remapProjects(request, (aliases, revision) => {
        const mapping = new Map(aliases.map(alias => [alias.alias, alias.projectId]));
        // The repository carries tombstones separately. They must not compete
        // with live records when several old addresses converge on one owner.
        // Attachments move by row below, so this read names their content instead of inlining it.
        const changes = projectWorkbenchClientStateRows(this.read(undefined, { attachmentsAsUrls: true, browserStateId: "remap" }).rows)
          .filter(change => change.change === "upsert");
        const identities = changes.map(change => recordIdentity(change.record));
        const moved: WorkbenchClientStateIdentity[] = [];
        const mutations: WorkbenchDatabaseMutation[] = [];
        for (const change of changes) {
          if (change.record.kind === "lastLaunchTarget") {
            const projectId = mapping.get(change.record.projectId);
            if (projectId && change.record.daemonRegistrationId === request.daemonRegistrationId) {
              mutations.push(...this.#put({ ...change.record, projectId }, revision));
            }
            continue;
          }
          const value = change.record;
          if (!("projectId" in value) || value.daemonRegistrationId !== request.daemonRegistrationId) continue;
          const projectId = mapping.get(value.projectId);
          if (!projectId) continue;
          const next = { ...value, projectId };
          const identity = recordIdentity(next as WorkbenchClientStateRecord);
          if (identities.some(existing => isDeepStrictEqual(existing, identity)) || moved.some(existing => isDeepStrictEqual(existing, identity))) {
            throw new Error("Project remap conflicts with existing saved state.");
          }
          moved.push(identity);
          if (value.kind === "composerDraft" || value.kind === "questionnaireDraft") {
            // Attachment rows and content move whole under the new draft instead of round-tripping through urls.
            const record = value.kind === "composerDraft"
              ? { ...value, projectId, value: { ...value.value, attachments: [] } }
              : { ...value, projectId, value: { ...value.value, attachments: [] } };
            mutations.push(...this.#put(record, revision), ...this.#attachments(value).reown(projectId));
          } else {
            mutations.push(...this.#put({ ...change.record, projectId } as WorkbenchClientStateRecord, revision));
          }
          mutations.push(...this.#delete(recordIdentity(change.record), revision));
        }
        return mutations;
      });
      return this.read(revision - 1);
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  /**
   * Logical project ids are never reused, so state for one outside `live` is unreachable: delete its preferences and
   * drop it from the saved selection. Resolves to the current revision; unchanged state commits nothing.
   */
  forgetLogicalProjects(live: ReadonlySet<string>) {
    const operation = this.#mutationQueue.then(() => {
      // Read only the logically keyed families; a full read would expand stored draft images.
      const rows = this.#readRows(this.#repository.currentVersion().revision);
      rows.logicalProjectPreferences = this.#repository.query(selectRows(appStateClientTables.logicalProjectPreferences, {}));      rows.lastProjectSelections = this.#repository.query(selectRows(appStateClientTables.lastProjectSelections, {}));
      rows.lastProjectSelectionProjects = this.#repository.query(selectRows(appStateClientTables.lastProjectSelectionProjects, {}));
      type ProjectKeyed = Extract<WorkbenchClientStateRecord, { kind: "logicalProjectPreference" | "lastProjectSelection" }>;
      const stale = projectWorkbenchClientStateRows(rows).flatMap((change): ProjectKeyed[] => {
        if (change.change !== "upsert") return [];
        const { record } = change;
        if (record.kind === "logicalProjectPreference") return live.has(record.logicalProjectId) ? [] : [record];
        return record.kind === "lastProjectSelection" && record.selectedProjectIds?.some(id => !live.has(id)) ? [record] : [];
      });
      if (!stale.length) return this.revision;
      return this.#repository.commit(revision => stale.flatMap(record => record.kind === "lastProjectSelection"
        ? this.#put({ ...record, selectedProjectIds: record.selectedProjectIds?.filter(id => live.has(id)) ?? null }, revision)
        : this.#delete(recordIdentity(record), revision)));
    });
    this.#mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #canonicalProject<Value extends WorkbenchClientStateRecord | WorkbenchClientStateIdentity>(value: Value): Value {
    if (!("projectId" in value)) return value;
    return { ...value, projectId: this.#repository.resolveProjectId(value.daemonRegistrationId, value.projectId) };
  }

  #readRows(sinceRevision: number, projection?: BrowserProjection): WorkbenchClientStateRows {
    // A full read hydrates every owner, so one table read filtered by owner replaces a query per owner.
    const fullRead = sinceRevision < 0;
    // Browsers replace their state with a full read, so its deletion tombstones would delete nothing; deltas keep them.
    // SQLite filters, so deltas never materialize the tombstones that build up in long-lived stores.
    const revised: { where?: { deleted: 0 }; whereAbove?: { revision: number } } = fullRead
      ? { where: { deleted: 0 } }
      : { whereAbove: { revision: sinceRevision } };
    const owned = <Owner, Row extends Owner>(
      owners: readonly Owner[], key: (owner: Owner) => string, all: () => Row[], one: (owner: Owner) => Row[],
    ): Row[] => {
      // Children carry no revision; a put rewrites them and bumps their owner, so only changed owners' children ride along.
      if (!owners.length) return [];
      if (!fullRead) return owners.flatMap(one);
      const keys = new Set(owners.map(key));
      return all().filter(row => keys.has(key(row)));
    };
    type ThreadOwner = { daemon_registration_id: string; project_id: string; thread_id: string };
    const threadKey = (row: ThreadOwner) => `${row.daemon_registration_id}\0${row.project_id}\0${row.thread_id}`;
    const threadOwner = ({ daemon_registration_id, project_id, thread_id }: ThreadOwner) => ({ daemon_registration_id, project_id, thread_id });
    type FileOwner = { daemon_registration_id: string; project_id: string; path: string };
    const fileKey = (row: FileOwner) => `${row.daemon_registration_id}\0${row.project_id}\0${row.path}`;
    const fileOwner = ({ daemon_registration_id, project_id, path }: FileOwner) => ({ daemon_registration_id, project_id, path });
    const composerDrafts = this.#repository.query(selectRows(appStateClientTables.composerDrafts, revised));
    const fileDrafts = this.#repository.query(selectRows(appStateClientTables.fileDrafts, revised));
    const fileDraftOwners: FileOwner[] = fileDrafts.filter(draft => !draft.deleted);
    const lastProjectSelections = this.#repository.query(selectRows(appStateClientTables.lastProjectSelections, revised));
    const questionnaireDrafts = this.#repository.query(selectRows(appStateClientTables.questionnaireDrafts, revised));
    // Mark tags carry no revision either; a put rewrites them and bumps their preference, so they ride along with it.
    const globalPreferences = this.#repository.query(selectRows(appStateClientTables.globalPreferences, revised));
    const logicalProjectPreferences = this.#repository.query(selectRows(appStateClientTables.logicalProjectPreferences, revised));
    type QuestionnaireOwner = { daemon_registration_id: string; project_id: string; thread_id: string; request_key: string };
    const questionnaireKey = (row: QuestionnaireOwner) => `${threadKey(row)}\0${row.request_key}`;
    const questionnaireOwner = (row: QuestionnaireOwner) => ({ ...threadOwner(row), request_key: row.request_key });
    return {
      composerDraftAttachments: owned(composerDrafts, threadKey,
        () => this.#repository.query(selectRows(appStateClientTables.composerDraftAttachments)),
        draft => this.#repository.query(selectRows(appStateClientTables.composerDraftAttachments, { where: threadOwner(draft) })),
      ).map(row => ({
          ...row, url: this.#attachmentUrl({
            kind: "composerDraft", daemonRegistrationId: row.daemon_registration_id,
            projectId: row.project_id, threadId: row.thread_id,
          }, row, projection),
        })),
      composerDraftReferences: owned(composerDrafts, threadKey,
        () => this.#repository.query(selectRows(appStateClientTables.composerDraftReferences)),
        draft => this.#repository.query(selectRows(appStateClientTables.composerDraftReferences, { where: threadOwner(draft) }))),
      composerDrafts,
      fileDraftHistories: owned(fileDraftOwners, fileKey,
        () => this.#repository.query(selectRows(appStateClientTables.fileDraftHistories)),
        draft => this.#repository.query(selectRows(appStateClientTables.fileDraftHistories, { where: fileOwner(draft) }))),
      fileDraftHistoryFrames: owned(fileDraftOwners, fileKey,
        () => this.#repository.query(selectRows(appStateClientTables.fileDraftHistoryFrames)),
        draft => this.#repository.query(selectRows(appStateClientTables.fileDraftHistoryFrames, { where: fileOwner(draft) }))),
      fileDrafts,
      globalMarkTags: globalPreferences.some(row => row.key === "markTags" && !row.deleted)
        ? this.#repository.query(selectRows(appStateClientTables.globalMarkTags))
        : [],
      globalPreferences,
      globalThreadHiddenDetails: globalPreferences.some(row => row.key === "threadDetailsHidden" && !row.deleted)
        ? this.#repository.query(selectRows(appStateClientTables.globalThreadHiddenDetails))
        : [],
      modelPreferences: this.#repository.query(selectRows(appStateClientTables.modelPreferences, revised)),
      modelGroupDisclosures: this.#repository.query(selectRows(appStateClientTables.modelGroupDisclosures, revised)),
      hiddenLimitAllowances: this.#repository.query(selectRows(appStateClientTables.hiddenLimitAllowances, revised)),
      foldedProjectFolders: this.#repository.query(selectRows(appStateClientTables.foldedProjectFolders, revised)),
      lastLaunchTarget: this.#repository.query(selectRows(appStateClientTables.lastLaunchTarget, revised)),
      lastProjectSelectionProjects: lastProjectSelections.length
        ? this.#repository.query(selectRows(appStateClientTables.lastProjectSelectionProjects))
        : [],
      lastProjectSelections,
      logicalProjectMarkTags: logicalProjectPreferences.filter(row => row.key === "markTags" && !row.deleted)
        .flatMap(row => this.#repository.query(selectRows(appStateClientTables.logicalProjectMarkTags, {
          where: { logical_project_id: row.logical_project_id },
        }))),
      logicalProjectPreferences,
      projectExpandedDirectories: this.#repository.query(selectRows(appStateClientTables.projectExpandedDirectories, revised)),
      projectPreferences: this.#repository.query(selectRows(appStateClientTables.projectPreferences, revised)),
      projectSidebarFolders: this.#repository.query(selectRows(appStateClientTables.projectSidebarFolders, revised)),
      projectSidebarPreferences: this.#repository.query(selectRows(appStateClientTables.projectSidebarPreferences, revised)),
      questionnaireDraftAnswers: owned(questionnaireDrafts, questionnaireKey,
        () => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftAnswers)),
        draft => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftAnswers, { where: questionnaireOwner(draft) }))),
      questionnaireDraftAttachments: owned(questionnaireDrafts, questionnaireKey,
        () => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftAttachments)),
        draft => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftAttachments, { where: questionnaireOwner(draft) })),
      ).map(row => ({
          ...row, url: this.#attachmentUrl({
            kind: "questionnaireDraft", daemonRegistrationId: row.daemon_registration_id,
            projectId: row.project_id, threadId: row.thread_id, requestKey: row.request_key,
          }, { ...row, id: row.key }, projection),
        })),
      questionnaireDraftSelections: owned(questionnaireDrafts, questionnaireKey,
        () => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftSelections)),
        draft => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftSelections, { where: questionnaireOwner(draft) }))),
      questionnaireDraftSources: owned(questionnaireDrafts, questionnaireKey,
        () => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftSources)),
        draft => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftSources, { where: questionnaireOwner(draft) }))),
      questionnaireDraftQuestions: owned(questionnaireDrafts, questionnaireKey,
        () => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftQuestions)),
        draft => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftQuestions, { where: questionnaireOwner(draft) }))),
      questionnaireDraftQuestionOptions: owned(questionnaireDrafts, questionnaireKey,
        () => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftQuestionOptions)),
        draft => this.#repository.query(selectRows(appStateClientTables.questionnaireDraftQuestionOptions, { where: questionnaireOwner(draft) }))),
      questionnaireDrafts,
      viewDocks: this.#repository.query(selectRows(appStateClientTables.viewDocks, revised)),
    };
  }

  #buildMutation(mutation: WorkbenchClientStateMutation, revision: number): WorkbenchDatabaseMutation[] {
    if (mutation.action === "put") return this.#put(mutation.record, revision);
    return this.#delete(mutation.identity, revision);
  }

  #put(record: WorkbenchClientStateRecord, revision: number): WorkbenchDatabaseMutation[] {
    switch (record.kind) {
      case "modelPreference":
        return [
          upsertRow(appStateTables.workbenchHarnesses, { id: record.harness }, { conflictColumns: ["id"], updateColumns: ["id"] }),
          upsertRow(appStateTables.modelPreferences, {
          harness: record.harness, model_id: record.modelId, favourite: Number(record.favourite) as 0 | 1, deleted: 0, revision,
          }, { conflictColumns: ["harness", "model_id"], updateColumns: ["favourite", "deleted", "revision"] }),
        ];
      case "modelGroupDisclosure":
        return [upsertRow(appStateTables.modelGroupDisclosures, {
          group_id: record.groupId, open: Number(record.open) as 0 | 1, deleted: 0, revision,
        }, { conflictColumns: ["group_id"], updateColumns: ["open", "deleted", "revision"] })];
      case "viewDock":
        return [upsertRow(appStateTables.viewDocks, {
          view: record.view, tabs: record.value.tabs, open: Number(record.value.open) as 0 | 1,
          edge: record.value.edge, mode: record.value.mode, width: record.value.width, height: record.value.height, deleted: 0, revision,
        }, { conflictColumns: ["view"], updateColumns: ["tabs", "open", "edge", "mode", "width", "height", "deleted", "revision"] })];
      case "hiddenLimitAllowance":
        return [
          upsertRow(appStateTables.workbenchHarnesses, { id: record.harness }, { conflictColumns: ["id"], updateColumns: ["id"] }),
          upsertRow(appStateTables.hiddenLimitAllowances, {
            harness: record.harness, models: record.models, deleted: 0, revision,
          }, { conflictColumns: ["harness", "models"], updateColumns: ["deleted", "revision"] }),
        ];
      case "foldedProjectFolder":
        return [upsertRow(appStateTables.foldedProjectFolders, {
          daemon_id: record.folder.daemonId, project_id: record.folder.projectId, deleted: 0, revision,
        }, { conflictColumns: ["daemon_id", "project_id"], updateColumns: ["deleted", "revision"] })];
      case "globalPreference":
        return [
          ...clearGlobalList(record.preference.key),
          upsertRow(appStateTables.globalPreferences, {
            ...scalarColumns(record.preference),
            deleted: 0,
            key: record.preference.key,
            revision,
          }, { conflictColumns: ["key"], updateColumns: ["boolean_value", "integer_value", "text_value", "deleted", "revision"] }),
          ...globalListInserts(record.preference),
        ];
      case "logicalProjectPreference": {
        const tags = record.preference.key === "markTags" ? record.preference.value : null;
        return [
          ...(tags ? this.#deleteLogicalProjectMarkTags(record.logicalProjectId) : []),
          upsertRow(appStateTables.logicalProjectPreferences, {
            ...scalarColumns(record.preference),
            deleted: 0,
            enabled: Number(record.preference.enabled) as 0 | 1,
            key: record.preference.key,
            logical_project_id: record.logicalProjectId,
            revision,
          }, { conflictColumns: ["logical_project_id", "key"],
            updateColumns: ["enabled", "boolean_value", "integer_value", "text_value", "deleted", "revision"] }),
          ...(tags ?? []).map((tag, position) => insertRow(appStateTables.logicalProjectMarkTags, {
            color: tag.color, logical_project_id: record.logicalProjectId, name: tag.name,
            owner_deleted: 0, owner_key: "markTags", position,
          })),
        ];
      }
      case "projectPreference":
        return [upsertRow(appStateTables.projectPreferences, {
          ...scalarColumns(record.preference),
          daemon_registration_id: record.daemonRegistrationId,
          deleted: 0,
          enabled: Number(record.preference.enabled) as 0 | 1,
          key: record.preference.key,
          project_id: record.projectId,
          revision,
        }, { conflictColumns: ["daemon_registration_id", "project_id", "key"], updateColumns: ["enabled", "boolean_value", "integer_value", "text_value", "deleted", "revision"] })];
      case "sidebarPreference":
        return [upsertRow(appStateTables.projectSidebarPreferences, {
          boolean_value: typeof record.preference.value === "boolean" ? Number(record.preference.value) as 0 | 1 : null,
          daemon_registration_id: record.daemonRegistrationId,
          deleted: 0,
          integer_value: typeof record.preference.value === "number" ? record.preference.value : null,
          key: record.preference.key,
          project_id: record.projectId,
          revision,
        }, { conflictColumns: ["daemon_registration_id", "project_id", "key"], updateColumns: ["boolean_value", "integer_value", "deleted", "revision"] })];
      case "sidebarFolder":
        return [upsertRow(appStateTables.projectSidebarFolders, {
          daemon_registration_id: record.daemonRegistrationId, deleted: 0, folder_id: record.folderId,
          project_id: record.projectId, revision, scope: record.scope,
        }, { conflictColumns: ["daemon_registration_id", "project_id", "scope", "folder_id"], updateColumns: ["deleted", "revision"] })];
      case "expandedDirectory":
        return [upsertRow(appStateTables.projectExpandedDirectories, {
          daemon_registration_id: record.daemonRegistrationId, deleted: 0, path: record.path,
          project_id: record.projectId, revision,
        }, { conflictColumns: ["daemon_registration_id", "project_id", "path"], updateColumns: ["deleted", "revision"] })];
      case "lastLaunchTarget":
        return [upsertRow(appStateTables.lastLaunchTarget, {
          daemon_registration_id: record.daemonRegistrationId, deleted: 0, id: "singleton",
          project_id: record.projectId, revision,
        }, { conflictColumns: ["id"], updateColumns: ["daemon_registration_id", "project_id", "deleted", "revision"] })];
      case "lastProjectSelection":
        return [
          deleteRows(appStateTables.lastProjectSelectionProjects, { owner_id: "singleton" }),
          upsertRow(appStateTables.lastProjectSelections, {
            deleted: 0,
            id: "singleton",
            mode: record.selectedProjectIds === null ? "unfiltered" : "explicit",
            revision,
          }, { conflictColumns: ["id"], updateColumns: ["mode", "deleted", "revision"] }),
          ...(record.selectedProjectIds ?? []).map((logicalProjectId, position) =>
            insertRow(appStateTables.lastProjectSelectionProjects, {
              logical_project_id: logicalProjectId,
              owner_deleted: 0,
              owner_id: "singleton",
              owner_mode: "explicit",
              position,
            })),
        ];
      case "fileDraft":
        return [upsertRow(appStateTables.fileDrafts, {
          baseline_content: record.value.baselineContent,
          content: record.value.content,
          daemon_registration_id: record.daemonRegistrationId,
          deleted: 0,
          expected_mtime_ms: record.value.expectedMtimeMs,
          head_content: record.value.headContent,
          mode: record.value.mode,
          path: record.path,
          project_id: record.projectId,
          revision,
        }, { conflictColumns: ["daemon_registration_id", "project_id", "path"], updateColumns: ["baseline_content", "content", "expected_mtime_ms", "head_content", "mode", "deleted", "revision"] }),
        ...this.#replaceFileDraftHistory(record)];
      case "composerDraft": {
        return [
          upsertRow(appStateTables.composerDrafts, {
            daemon_registration_id: record.daemonRegistrationId,
            deleted: 0,
            project_id: record.projectId,
            revision,
            text: record.value.text,
            thread_id: record.threadId,
            updated_at: record.value.updatedAt,
          }, { conflictColumns: ["daemon_registration_id", "project_id", "thread_id"], updateColumns: ["text", "updated_at", "deleted", "revision"] }),
          ...this.#replaceComposerReferences(record),
          ...this.#replaceAttachments(this.#attachments(record), record.value.attachments),
        ];
      }
      case "questionnaireDraft":
        return [
          ...this.#deleteQuestionnaireChildren(record, false),
          upsertRow(appStateTables.questionnaireDrafts, {
            daemon_registration_id: record.daemonRegistrationId,
            deleted: 0,
            project_id: record.projectId,
            request_key: record.requestKey,
            revision,
            thread_id: record.threadId,
            updated_at: record.value.updatedAt,
          }, { conflictColumns: ["daemon_registration_id", "project_id", "thread_id", "request_key"], updateColumns: ["updated_at", "deleted", "revision"] }),
          ...Object.entries(record.value.customValues).map(([key, answer]) => insertRow(appStateTables.questionnaireDraftAnswers, {
            answer, daemon_registration_id: record.daemonRegistrationId, key, owner_deleted: 0,
            project_id: record.projectId, request_key: record.requestKey, thread_id: record.threadId,
          })),
          ...Object.entries(record.value.selectedValues).flatMap(([key, values]) => values.map((value) => insertRow(appStateTables.questionnaireDraftSelections, {
            daemon_registration_id: record.daemonRegistrationId, key, owner_deleted: 0,
            project_id: record.projectId, request_key: record.requestKey, thread_id: record.threadId, value,
          }))),
          ...this.#insertQuestionnaireSource(record),
          ...this.#replaceAttachments(this.#attachments(record), record.value.attachments),
        ];
    }
  }

  #delete(identity: WorkbenchClientStateIdentity, revision: number): WorkbenchDatabaseMutation[] {
    switch (identity.kind) {
      case "modelPreference":
        return [updateRows(appStateTables.modelPreferences, { deleted: 1, revision }, {
          harness: identity.harness, model_id: identity.modelId,
        })];
      case "modelGroupDisclosure":
        return [updateRows(appStateTables.modelGroupDisclosures, { deleted: 1, revision }, {
          group_id: identity.groupId,
        })];
      case "viewDock":
        return [updateRows(appStateTables.viewDocks, { deleted: 1, revision }, { view: identity.view })];
      case "hiddenLimitAllowance":
        return [updateRows(appStateTables.hiddenLimitAllowances, { deleted: 1, revision }, {
          harness: identity.harness, models: identity.models,
        })];
      case "foldedProjectFolder":
        return [updateRows(appStateTables.foldedProjectFolders, { deleted: 1, revision }, {
          daemon_id: identity.folder.daemonId, project_id: identity.folder.projectId,
        })];
      case "globalPreference":
        return [
          ...clearGlobalList(identity.key),
          updateRows(appStateTables.globalPreferences, {
            boolean_value: null, deleted: 1, integer_value: null, revision, text_value: null,
          }, { key: identity.key }),
        ];
      case "logicalProjectPreference":
        return [
          ...(identity.key === "markTags" ? this.#deleteLogicalProjectMarkTags(identity.logicalProjectId) : []),
          updateRows(appStateTables.logicalProjectPreferences, {
            boolean_value: null, deleted: 1, enabled: null, integer_value: null, revision, text_value: null,
          }, { key: identity.key, logical_project_id: identity.logicalProjectId }),
        ];
      case "lastLaunchTarget":
        return [updateRows(appStateTables.lastLaunchTarget, { deleted: 1, project_id: "", revision }, { id: "singleton" })];
      case "lastProjectSelection":
        return [
          deleteRows(appStateTables.lastProjectSelectionProjects, { owner_id: "singleton" }),
          updateRows(appStateTables.lastProjectSelections, {
            deleted: 1, mode: null, revision,
          }, { id: "singleton" }),
        ];
      case "projectPreference":
        return [updateRows(appStateTables.projectPreferences, {
          boolean_value: null, deleted: 1, enabled: null, integer_value: null, revision, text_value: null,
        }, { daemon_registration_id: identity.daemonRegistrationId, key: identity.key, project_id: identity.projectId })];
      case "sidebarPreference":
        return [updateRows(appStateTables.projectSidebarPreferences, {
          boolean_value: null, deleted: 1, integer_value: null, revision,
        }, { daemon_registration_id: identity.daemonRegistrationId, key: identity.key, project_id: identity.projectId })];
      case "sidebarFolder":
        return [updateRows(appStateTables.projectSidebarFolders, { deleted: 1, revision }, {
          daemon_registration_id: identity.daemonRegistrationId, folder_id: identity.folderId,
          project_id: identity.projectId, scope: identity.scope,
        })];
      case "expandedDirectory":
        return [updateRows(appStateTables.projectExpandedDirectories, { deleted: 1, revision }, {
          daemon_registration_id: identity.daemonRegistrationId, path: identity.path, project_id: identity.projectId,
        })];
      case "fileDraft":
        return [...this.#deleteFileDraftHistory(identity), updateRows(appStateTables.fileDrafts, {
          baseline_content: null, content: null, deleted: 1, expected_mtime_ms: null,
          head_content: null, mode: null, revision,
        }, { daemon_registration_id: identity.daemonRegistrationId, path: identity.path, project_id: identity.projectId })];
      case "composerDraft":
        return [
          // Children reference the live draft row, so they go before its tombstone.
          this.#attachments(identity).deleteChunks(),
          this.#attachments(identity).remove(),
          deleteRows(appStateTables.composerDraftReferences, {
            daemon_registration_id: identity.daemonRegistrationId, project_id: identity.projectId, thread_id: identity.threadId,
          }),
          updateRows(appStateTables.composerDrafts, { deleted: 1, revision, text: null, updated_at: null }, {
            daemon_registration_id: identity.daemonRegistrationId, project_id: identity.projectId, thread_id: identity.threadId,
          }),
        ];
      case "questionnaireDraft":
        return [
          ...this.#deleteQuestionnaireChildren(identity),
          updateRows(appStateTables.questionnaireDrafts, { deleted: 1, revision, updated_at: null }, {
            daemon_registration_id: identity.daemonRegistrationId, project_id: identity.projectId,
            request_key: identity.requestKey, thread_id: identity.threadId,
          }),
        ];
    }
  }

  #deleteLogicalProjectMarkTags(logicalProjectId: string): WorkbenchDatabaseMutation[] {
    return [deleteRows(appStateTables.logicalProjectMarkTags, { logical_project_id: logicalProjectId, owner_key: "markTags" })];
  }

  #deleteQuestionnaireChildren(identity: Extract<
    WorkbenchClientStateIdentity | WorkbenchClientStateRecord,
    { kind: "questionnaireDraft" }
  >, includeAttachments = true): WorkbenchDatabaseMutation[] {
    const where = {
      daemon_registration_id: identity.daemonRegistrationId,
      project_id: identity.projectId,
      request_key: identity.requestKey,
      thread_id: identity.threadId,
    };
    return [
      deleteRows(appStateTables.questionnaireDraftAnswers, where),
      deleteRows(appStateTables.questionnaireDraftSelections, where),
      deleteRows(appStateTables.questionnaireDraftQuestionOptions, where),
      deleteRows(appStateTables.questionnaireDraftQuestions, where),
      deleteRows(appStateTables.questionnaireDraftSources, where),
      ...(includeAttachments ? [this.#attachments(identity).deleteChunks(), this.#attachments(identity).remove()] : []),
    ];
  }

  /** The questions a status-row questionnaire's draft answers, rewritten with every save. */
  #insertQuestionnaireSource(record: Extract<WorkbenchClientStateRecord, { kind: "questionnaireDraft" }>): WorkbenchDatabaseMutation[] {
    const source = record.value.source;
    if (!source) return [];
    const owner = {
      daemon_registration_id: record.daemonRegistrationId, owner_deleted: 0 as const,
      project_id: record.projectId, request_key: record.requestKey, thread_id: record.threadId,
    };
    return [
      insertRow(appStateTables.questionnaireDraftSources, { ...owner, asked_after_item_id: source.askedAfterItemId }),
      ...source.questions.flatMap((question, position) => [
        insertRow(appStateTables.questionnaireDraftQuestions, {
          ...owner, position, question_id: question.id, header: question.header, question: question.question,
        }),
        ...question.options.map((option, optionPosition) => insertRow(appStateTables.questionnaireDraftQuestionOptions, {
          ...owner, question_position: position, position: optionPosition, label: option.label, description: option.description,
        })),
      ]),
    ];
  }

  #deleteFileDraftHistory(identity: Extract<WorkbenchClientStateIdentity | WorkbenchClientStateRecord, { kind: "fileDraft" }>) {
    const owner = { daemon_registration_id: identity.daemonRegistrationId, project_id: identity.projectId, path: identity.path };
    return [deleteRows(appStateTables.fileDraftHistoryFrames, owner), deleteRows(appStateTables.fileDraftHistories, owner)];
  }

  /** History only ever describes the content saved beside it, so every put replaces it, and one without history drops it. */
  #replaceFileDraftHistory(record: Extract<WorkbenchClientStateRecord, { kind: "fileDraft" }>) {
    const history = record.value.history;
    if (!history) return this.#deleteFileDraftHistory(record);
    const owner = { daemon_registration_id: record.daemonRegistrationId, project_id: record.projectId, path: record.path };
    return [
      ...this.#deleteFileDraftHistory(record),
      insertRow(appStateTables.fileDraftHistories, { ...owner, current_index: history.currentIndex }),
      ...history.frames.map((frame, position) => insertRow(appStateTables.fileDraftHistoryFrames, frame.kind === "snapshot"
        ? { ...owner, position, kind: "snapshot", content: frame.content, patch_start: null,
          deleted_text: null, inserted_text: null, timestamp: Math.round(frame.timestamp) }
        : { ...owner, position, kind: "patch", content: null, patch_start: frame.start,
          deleted_text: frame.deletedText, inserted_text: frame.insertedText, timestamp: Math.round(frame.timestamp) })),
    ];
  }

  #replaceComposerReferences(record: Extract<WorkbenchClientStateRecord, { kind: "composerDraft" }>) {
    if (record.value.references == null) return [];
    const owner = {
      daemon_registration_id: record.daemonRegistrationId,
      project_id: record.projectId,
      thread_id: record.threadId,
    };
    return [
      deleteRows(appStateTables.composerDraftReferences, owner),
      ...record.value.references.map((reference, position) => insertRow(appStateTables.composerDraftReferences, {
        ...owner,
        owner_deleted: 0,
        position,
        kind: reference.kind,
        body: reference.kind === "feedback" ? reference.report : reference.text,
        feedback_id: reference.kind === "feedback" ? reference.id : null,
        feedback_daemon_id: reference.kind === "feedback" ? reference.daemonId : null,
        feedback_category: reference.kind === "feedback" ? reference.category : null,
        feedback_title: reference.kind === "feedback" ? reference.title : null,
        feedback_author: reference.kind === "feedback" ? reference.author : null,
        feedback_thread: reference.kind === "feedback" ? reference.thread : null,
        feedback_created_at: reference.kind === "feedback" ? reference.createdAt : null,
      })),
    ];
  }
}
