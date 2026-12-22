/*
 * Exports:
 * - WorkbenchPresentationRepositoryOptions: durable shared-presentation database path.
 * - default WorkbenchPresentationRepository: own project, draft (incl. renames, chunked images and files, project file pointers), layout,
 *   thread-snooze, thread-pin, home folder (incl. grouping promoted threads once) and draft-import transactions, projecting compact launch
 *   history and one shared frozen snapshot per revision; folder registration merges projects whose folders all re-keyed
 *   into their successor identity.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import migrateWorkbenchDatabase from "workbench-shared/database/workbench-database-migration";
import recoverWorkbenchDatabase from "workbench-shared/database/recover-workbench-database";
import { assertSchemaReleaseManifest } from "workbench-shared/database/schema/schema-release-manifest";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import {
  readComposerProfileSelection, WorkbenchComposerProfileSelectionSchema,
} from "workbench-shared/workbench/thread/composer-profile-selection";
import {
  PresentationDraftInputSchema, PresentationMutationSchema, PresentationSnapshotSchema,
  type PresentationDraftReference, type PresentationMutation, type PresentationSnapshot,
} from "workbench-shared/state/workbench-presentation-state";
import { presentationSchema, type PresentationRows } from "workbench-shared/state/workbench-presentation-schema";
import type { PresentationImportSource } from "workbench-shared/state/workbench-presentation-import";
import { ThreadSnoozeSchema } from "workbench-shared/workbench/thread/thread-snooze";
import { normalizeThreadTitle } from "workbench-shared/workbench/thread/thread-title";
import releases from "workbench-shared/state/workbench-presentation-releases";
import {
  DraftIdSchema, FolderIdSchema, ThreadDisplayKeySchema, WorkbenchThreadIdSchema, type DaemonId,
} from "workbench-shared/workbench/identity";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import { getThreadDisplayDraftKey, getThreadDisplayThreadKey } from "workbench-shared/workbench/thread/thread-display-layout";
import { isDaemonOwnedProject } from "workbench-shared/workbench/project/workbench-project-projection";
import type { WorkbenchHarness } from "workbench-shared/types";
import resolveWorkbenchDataRoot from "workbench-shared/workbench-data-root";
import {
  DRAFT_ATTACHMENT_CHUNK_BYTES, DRAFT_ATTACHMENT_MAX_CHUNKS, DRAFT_IMAGE_MAX_BYTES, DraftAttachmentCompletionSchema,
  type DraftAttachmentCompletion,
} from "workbench-shared/workbench/thread/draft-attachment-upload";

export interface WorkbenchPresentationRepositoryOptions {
  databasePath?: string;
  onDiagnostic?(message: string): void;
}

type DraftRow = PresentationRows["drafts"];
type LocationRow = PresentationRows["locations"];
type ReceiptRow = PresentationRows["receipts"];
type StoredHomeFolder = NonNullable<PresentationSnapshot["homeFolders"]>[number];

const fallbackSelection = WorkbenchComposerProfileSelectionSchema.parse({
  kind: "custom",
  settings: {
    agentPath: null, harness: "codex", model: "",
    reasoningEffort: null, serviceTier: null,
  },
});

export default class WorkbenchPresentationRepository {
  readonly databasePath: string;
  private database: Database.Database | null = null;
  private opening: Promise<void> | null = null;
  private snapshot: { database: Database.Database; revision: number; value: PresentationSnapshot } | null = null;

  constructor(private readonly options: WorkbenchPresentationRepositoryOptions = {}) {
    this.databasePath = path.resolve(options.databasePath
      ?? path.join(resolveWorkbenchDataRoot(), "app", "presentation-state.sqlite3"));
  }

  async start(beforeMigration?: (backupPath: string) => void) {
    if (this.database || this.opening) throw new Error("Presentation database has already started.");
    this.opening = this.open(beforeMigration);
    try { await this.opening; }
    finally { this.opening = null; }
  }

  private async open(beforeMigration?: (backupPath: string) => void) {
    assertSchemaReleaseManifest(presentationSchema, releases, "presentation");
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
    await recoverWorkbenchDatabase(this.databasePath, presentationSchema, beforeMigration);
    const database = new Database(this.databasePath);
    try {
      database.pragma("foreign_keys = ON");
      await migrateWorkbenchDatabase(database, presentationSchema, { beforeMigration });
      database.prepare("INSERT OR IGNORE INTO presentation_metadata(id, revision) VALUES ('singleton', 0)").run();
      this.database = database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  async close() {
    await this.opening;
    this.database?.close();
    this.database = null;
    this.snapshot = null;
  }

  async resume(backupPath?: string) {
    if (this.database) return;
    if (backupPath) {
      const { restoreWorkbenchDatabaseBackup } = await import("workbench-shared/database/workbench-database-migration");
      await restoreWorkbenchDatabaseBackup(backupPath, this.databasePath);
    }
    await this.start();
  }

  readImportReceipts(daemonId: DaemonId, sources: readonly PresentationImportSource[]) {
    const read = this.requireDatabase().prepare(`
      SELECT 1 FROM presentation_import_receipts
      WHERE daemon_id = ? AND source_kind = ? AND source_id = ?
    `);
    return sources.filter(source => Boolean(read.get(daemonId, source.kind, source.sourceId)));
  }

  /** Every logical project id that exists; anything else is gone for good. */
  readProjectIds() {
    return this.requireDatabase().prepare("SELECT id FROM presentation_projects ORDER BY label, id").pluck().all() as string[];
  }

  readRevision() {
    return (this.requireDatabase().prepare("SELECT revision FROM presentation_metadata WHERE id = 'singleton'")
      .get() as { revision: number }).revision;
  }

  readAcceptedLaunch(draftId: string): { threadId: string; harness: WorkbenchHarness } | null {
    const receipt = this.requireDatabase().prepare(
      "SELECT accepted_thread_id, selection_json FROM presentation_drafts WHERE id = ? AND phase = 'accepted'",
    ).get(draftId) as Pick<DraftRow, "accepted_thread_id" | "selection_json"> | undefined;
    if (!receipt?.accepted_thread_id) return null;
    // The recorded selection is the applied launch intent, so a retried launch reports the real identity.
    return { threadId: receipt.accepted_thread_id, harness: this.selection(receipt.selection_json).settings.harness };
  }

  /**
   * Hot projections read the snapshot per daemon delta; one parsed copy serves every reader until a write or revision
   * change, frozen because they all share it.
   */
  read(): PresentationSnapshot {
    const db = this.requireDatabase();
    const { revision } = db.prepare("SELECT revision FROM presentation_metadata WHERE id = 'singleton'")
      .get() as PresentationRows["metadata"];
    if (this.snapshot?.database === db && this.snapshot.revision === revision) return this.snapshot.value;
    const value = freezeDeeply(this.readSnapshot(db, revision));
    this.snapshot = { database: db, revision, value };
    return value;
  }

  private readSnapshot(db: Database.Database, revision: number): PresentationSnapshot {
    const daemons = db.prepare("SELECT * FROM presentation_daemons ORDER BY id")
      .all() as PresentationRows["daemons"][];
    const projects = db.prepare("SELECT * FROM presentation_projects ORDER BY label, id")
      .all() as PresentationRows["projects"][];
    const locations = db.prepare("SELECT * FROM presentation_locations ORDER BY daemon_id, project_id")
      .all() as LocationRow[];
    const defaults = db.prepare("SELECT * FROM presentation_new_thread_defaults ORDER BY daemon_id, project_id")
      .all() as PresentationRows["defaults"][];
    const drafts = db.prepare("SELECT * FROM presentation_drafts WHERE phase IN ('unsent', 'submitting') ORDER BY updated_at DESC, id")
      .all() as DraftRow[];
    const recentLaunches = db.prepare(`
      SELECT logical_project_id, daemon_id, project_id, MAX(revision) AS revision
      FROM presentation_drafts WHERE phase = 'accepted'
      GROUP BY logical_project_id, daemon_id, project_id
      ORDER BY revision DESC, logical_project_id, daemon_id, project_id
    `).all() as Array<Pick<DraftRow, "logical_project_id" | "daemon_id" | "project_id" | "revision">>;
    const attachments = db.prepare(`
      SELECT draft_id, id, kind, media_type, content_hash, content_length, file_name, file_path
      FROM presentation_draft_attachments ORDER BY draft_id, position, id
    `).all() as Array<Pick<PresentationRows["attachments"],
      "draft_id" | "id" | "kind" | "media_type" | "content_hash" | "content_length" | "file_name" | "file_path">>;
    const references = this.readReferences();
    const folders = db.prepare("SELECT * FROM presentation_folders ORDER BY scope, position, id")
      .all() as PresentationRows["folders"][];
    const members = db.prepare("SELECT * FROM presentation_layout_members ORDER BY scope, position, id")
      .all() as PresentationRows["members"][];
    const divergences = db.prepare("SELECT * FROM presentation_source_divergences ORDER BY daemon_id, source_kind, source_id")
      .all() as PresentationRows["divergences"][];
    const sourceMappings = db.prepare("SELECT * FROM presentation_source_mappings ORDER BY daemon_id, source_kind, source_id")
      .all() as PresentationRows["mappings"][];
    const hiddenLocations = db.prepare("SELECT * FROM presentation_hidden_locations ORDER BY logical_project_id, daemon_id, project_id")
      .all() as PresentationRows["hiddenLocations"][];
    return PresentationSnapshotSchema.parse({
      revision,
      daemons: daemons.map(row => ({ id: row.id, hostname: row.hostname })),
      projects: projects.map(row => ({ id: row.id, matchKey: row.match_key, label: row.label })),
      locations: locations.map(row => ({
        target: { daemonId: row.daemon_id, projectId: row.project_id },
        logicalProjectId: row.logical_project_id, identityKey: row.identity_key,
        name: row.name, rootPath: row.root_path,
      })),
      defaults: defaults.map(row => ({
        target: { daemonId: row.daemon_id, projectId: row.project_id },
        selection: this.selection(row.selection_json), revision: row.revision,
      })),
      recentLaunches: recentLaunches.map(row => ({
        logicalProjectId: row.logical_project_id,
        target: { daemonId: row.daemon_id, projectId: row.project_id },
        revision: row.revision,
      })),
      drafts: drafts.map(row => ({
        id: row.id, logicalProjectId: row.logical_project_id,
        target: { daemonId: row.daemon_id, projectId: row.project_id },
        prompt: row.prompt, references: references.get(row.id) ?? [], selection: this.selection(row.selection_json),
        pinned: Boolean(row.pinned), snoozed: Boolean(row.snoozed), title: row.title,
        updatedAt: row.updated_at, revision: row.revision, phase: row.phase,
        launchId: row.launch_id, acceptedThreadId: row.accepted_thread_id,
        attachments: attachments.filter(item => item.draft_id === row.id).map(item => item.kind === "projectFile"
          ? { id: item.id, kind: item.kind, name: item.file_name, path: item.file_path, bytes: item.content_length }
          : item.kind === "file"
            ? { id: item.id, kind: item.kind, mediaType: item.media_type, contentHash: item.content_hash,
              name: item.file_name, bytes: item.content_length }
            : { id: item.id, mediaType: item.media_type, contentHash: item.content_hash }),
      })),
      folders: folders.map(row => ({
        id: row.id, scope: row.scope, logicalProjectId: row.logical_project_id,
        title: row.title, position: row.position,
      })),
      members: members.map(row => ({
        id: row.id, scope: row.scope, logicalProjectId: row.logical_project_id,
        folderId: row.folder_id, kind: row.kind, draftId: row.draft_id,
        thread: row.kind === "thread" && row.daemon_id && row.project_id && row.thread_id
          ? { location: { daemonId: row.daemon_id, projectId: row.project_id }, threadId: row.thread_id } : null,
        position: row.position,
      })),
      divergences: divergences.map(row => ({
        daemonId: row.daemon_id, sourceKind: row.source_kind, sourceId: row.source_id,
        importedRevision: row.imported_revision, latestRevision: row.latest_revision,
      })),
      sourceMappings: sourceMappings.map(row => ({
        daemonId: row.daemon_id, sourceKind: row.source_kind,
        sourceId: row.source_id, targetId: row.target_id, sourceRevision: row.source_revision,
      })),
      hiddenLocations: hiddenLocations.map(row => ({
        logicalProjectId: row.logical_project_id,
        target: { daemonId: row.daemon_id, projectId: row.project_id },
      })),
      threadSnoozes: this.readThreadSnoozes(db),
      threadPins: db.prepare("SELECT thread_id FROM presentation_thread_pins ORDER BY thread_id").pluck().all(),
      homeFolders: this.readHomeFolders(db),
    });
  }

  private readHomeFolders(db: Database.Database): StoredHomeFolder[] {
    const folders = db.prepare("SELECT * FROM presentation_home_folders ORDER BY position, id").all() as PresentationRows["homeFolders"][];
    const members = Map.groupBy(db.prepare("SELECT * FROM presentation_home_folder_members ORDER BY folder_id, position")
      .all() as PresentationRows["homeFolderMembers"][], row => row.folder_id);
    return folders.flatMap(row => {
      const keys = (members.get(row.id) ?? []).map(member => ThreadDisplayKeySchema.parse(member.member_key));
      return keys.length ? [{
        folderId: FolderIdSchema.parse(row.id), title: row.title, keys,
        ...(row.priority === "main" ? {} : { priority: row.priority }),
        ...(row.priority === "pinned" ? { pinnedBeforeKey: row.pinned_before } : {}),
      }] : [];
    });
  }

  /** Replaces every home folder; list order is folder order. */
  private writeHomeFolders(db: Database.Database, folders: readonly StoredHomeFolder[]) {
    db.prepare("DELETE FROM presentation_home_folder_members").run();
    db.prepare("DELETE FROM presentation_home_folders").run();
    const folder = db.prepare("INSERT INTO presentation_home_folders(id, title, priority, pinned_before, position) VALUES (?, ?, ?, ?, ?)");
    const member = db.prepare("INSERT INTO presentation_home_folder_members(member_key, folder_id, position) VALUES (?, ?, ?)");
    folders.forEach((value, position) => {
      folder.run(value.folderId, value.title, value.priority ?? "main", value.priority === "pinned" ? value.pinnedBeforeKey ?? null : null, position);
      value.keys.forEach((key, at) => member.run(key, value.folderId, at));
    });
  }

  /** Unchanged folders publish no revision. */
  private editHomeFolders(input: Extract<PresentationMutation, { kind: "editHomeFolders" }>) {
    const db = this.requireDatabase();
    if (this.currentRevision(db) !== input.expectedRevision) throw new Error("Layout changed in another browser.");
    const current = this.readHomeFolders(db);
    const next = HomeFolders.edit(current, input.edit, key => ThreadDisplayKeySchema.parse(key));
    if (areDeeplyEqual(current, next)) return;
    this.writeHomeFolders(db, next);
    this.nextRevision();
  }

  /** Each promoted thread joins its parent's folder, or a new one for the pair, once; a receipt keeps the user's later moves. */
  private groupPromotedThreads(input: Extract<PresentationMutation, { kind: "groupPromotedThreads" }>) {
    const db = this.requireDatabase();
    const receipt = db.prepare("INSERT OR IGNORE INTO presentation_promotion_groupings(thread_id) VALUES (?)");
    let folders = this.readHomeFolders(db);
    const before = folders;
    let received = 0;
    for (const promotion of input.promotions) {
      if (!receipt.run(promotion.threadId).changes) continue;
      received++;
      const sourceKey = getThreadDisplayThreadKey(promotion.threadId);
      const parentKey = getThreadDisplayThreadKey(promotion.parentThreadId);
      const parentFolder = folders.find(folder => folder.keys.includes(parentKey));
      folders = HomeFolders.edit(folders, parentFolder
        ? { kind: "join", folderId: parentFolder.folderId, sourceKey }
        : { kind: "group", folderId: promotion.folderId, targetKey: parentKey, sourceKey, title: promotion.title },
      key => ThreadDisplayKeySchema.parse(key));
    }
    if (!received) return;
    if (!areDeeplyEqual(before, folders)) this.writeHomeFolders(db, folders);
    this.nextRevision();
  }

  /** A launched draft's folder spot passes to its thread; a deleted draft leaves its folder. The caller publishes the revision. */
  private replaceHomeFolderMember(db: Database.Database, draftId: string, threadId: string | null) {
    const draftKey = getThreadDisplayDraftKey(DraftIdSchema.parse(draftId));
    const current = this.readHomeFolders(db);
    if (!current.some(folder => folder.keys.includes(draftKey))) return;
    const threadKey = threadId ? getThreadDisplayThreadKey(WorkbenchThreadIdSchema.parse(threadId)) : null;
    this.writeHomeFolders(db, threadKey
      ? current.map(folder => ({ ...folder, keys: folder.keys.map(key => key === draftKey ? threadKey : key) }))
      : HomeFolders.edit(current, { kind: "leave", sourceKey: draftKey }, key => ThreadDisplayKeySchema.parse(key)));
  }

  private currentRevision(db: Database.Database) {
    return db.prepare("SELECT revision FROM presentation_metadata WHERE id = 'singleton'").pluck().get() as number;
  }

  private readThreadSnoozes(db: Database.Database) {
    const snoozes = db.prepare("SELECT * FROM presentation_thread_snoozes ORDER BY thread_id")
      .all() as PresentationRows["threadSnoozes"][];
    const targets = Map.groupBy(db.prepare("SELECT * FROM presentation_thread_snooze_targets ORDER BY source_thread_id, target_thread_id")
      .all() as PresentationRows["threadSnoozeTargets"][], row => row.source_thread_id);
    return snoozes.map(row => ThreadSnoozeSchema.parse({
      threadId: row.thread_id,
      basis: { lifecycleKind: row.basis_lifecycle_kind, turnId: row.basis_turn_id, questionnaireKey: row.basis_questionnaire_key },
      targets: (targets.get(row.thread_id) ?? []).map(target => ({
        threadId: target.target_thread_id,
        projectId: target.target_project_id, title: target.title,
      })),
    }));
  }

  mutate(value: PresentationMutation) {
    const mutation = PresentationMutationSchema.parse(value);
    const db = this.requireDatabase();
    this.snapshot = null;
    db.transaction(() => this.applyMutation(mutation))();
    return this.read();
  }

  mutateImportBatch(values: readonly PresentationMutation[]) {
    if (!values.length || values.length > 20) throw new Error("Import batch size is invalid.");
    const mutations = values.map(value => PresentationMutationSchema.parse(value));
    if (mutations.some(value => value.kind !== "importDraft" && value.kind !== "finishImportDraft")) {
      throw new Error("Import batch contains a non-import mutation.");
    }
    this.snapshot = null;
    this.requireDatabase().transaction(() => {
      for (const mutation of mutations) this.applyMutation(mutation);
    })();
    return { accepted: true as const };
  }

  private applyMutation(mutation: PresentationMutation) {
    switch (mutation.kind) {
      case "registerLocations": this.registerLocations(mutation); break;
      case "putDraft": this.putDraft(mutation); break;
      case "deleteDraft": this.deleteDraft(mutation); break;
      case "setDraftPriority": this.setDraftPriority(mutation); break;
      case "setDraftTitle": this.setDraftTitle(mutation); break;
      case "setLocationsHidden": this.setLocationsHidden(mutation); break;
      case "setThreadSnoozes": this.setThreadSnoozes(mutation); break;
      case "setThreadPins": this.setThreadPins(mutation); break;
      case "deleteAttachment": this.deleteAttachment(mutation); break;
      case "putProjectFileAttachment": this.putProjectFileAttachment(mutation); break;
      case "reserveLaunch": this.reserveLaunch(mutation); break;
      case "completeLaunch": this.completeLaunch(mutation); break;
      case "releaseLaunch": this.releaseLaunch(mutation); break;
      case "editHomeFolders": this.editHomeFolders(mutation); break;
      case "groupPromotedThreads": this.groupPromotedThreads(mutation); break;
      case "saveLayout": this.saveLayout(mutation); break;
      case "saveLayouts": this.saveLayouts(mutation); break;
      case "importDraft": this.importDraft(mutation); break;
      case "finishImportDraft": this.finishImportDraft(mutation); break;
    }
  }

  /** A stored image or file's content; a project file has none. */
  readAttachment(draftId: string, id: string) {
    const db = this.requireDatabase();
    const meta = db.prepare(`
      SELECT media_type, content_length, file_name FROM presentation_draft_attachments
      WHERE draft_id = ? AND id = ? AND kind != 'projectFile'
    `).get(draftId, id) as { media_type: string; content_length: number; file_name: string | null } | undefined;
    if (!meta) return undefined;
    const chunk = db.prepare("SELECT content FROM presentation_attachment_chunks WHERE draft_id = ? AND attachment_id = ? AND chunk_index = ?");
    return {
      ...meta,
      // One query per chunk: a streamed gigabyte must not hold the connection's open cursor across every await.
      *chunks(): Iterable<{ content: Buffer }> {
        for (let index = 0; ; index += 1) {
          const row = chunk.get(draftId, id, index) as { content: Buffer } | undefined;
          if (!row) return;
          yield row;
        }
      },
    };
  }

  putAttachmentChunk(draftId: string, id: string, index: number, bytes: Buffer) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= DRAFT_ATTACHMENT_MAX_CHUNKS
      || !bytes.length || bytes.length > DRAFT_ATTACHMENT_CHUNK_BYTES) {
      throw new Error("Attachment chunk is invalid.");
    }
    const db = this.requireDatabase();
    db.transaction(() => {
      const draft = this.draft(draftId);
      if (!draft || (draft.phase !== "unsent" && draft.phase !== "importing")) {
        throw new Error("Attachment owner is unavailable.");
      }
      if (db.prepare("SELECT 1 FROM presentation_draft_attachments WHERE draft_id = ? AND id = ?")
        .get(draftId, id)) throw new Error("Attachment is already complete.");
      db.prepare(`
        INSERT INTO presentation_attachment_chunks(draft_id, attachment_id, chunk_index, content)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(draft_id, attachment_id, chunk_index) DO UPDATE SET content = excluded.content
      `).run(draftId, id, index, bytes);
    })();
  }

  completeAttachment(draftId: string, id: string, input: DraftAttachmentCompletion) {
    const completion = DraftAttachmentCompletionSchema.parse(input);
    const db = this.requireDatabase();
    this.snapshot = null;
    db.transaction(() => {
      const draft = this.draft(draftId);
      if (!draft || (draft.phase !== "unsent" && draft.phase !== "importing")) {
        throw new Error("Attachment owner is unavailable.");
      }
      const chunks = db.prepare(`
        SELECT chunk_index, content FROM presentation_attachment_chunks
        WHERE draft_id = ? AND attachment_id = ? ORDER BY chunk_index
      `).iterate(draftId, id) as Iterable<{ chunk_index: number; content: Buffer }>;
      const hash = createHash("sha256");
      let length = 0;
      let index = 0;
      for (const part of chunks) {
        if (part.chunk_index !== index) throw new Error("Attachment transfer is incomplete.");
        hash.update(part.content);
        length += part.content.length;
        index += 1;
      }
      if (index !== completion.count) throw new Error("Attachment transfer is incomplete.");
      if (completion.kind === "image" && length > DRAFT_IMAGE_MAX_BYTES) throw new Error("Draft image exceeds its size limit.");
      // Browsers skip hashing large files; the server's digest is the one kept either way.
      const contentHash = hash.digest("hex");
      if (completion.hash && contentHash !== completion.hash) {
        throw new Error("Attachment content does not match its expected digest.");
      }
      db.prepare(`
        INSERT INTO presentation_draft_attachments(draft_id, id, media_type, content_length, content_hash, position, kind, file_name)
        VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM presentation_draft_attachments WHERE draft_id = ?), ?, ?)
        ON CONFLICT(draft_id, id) DO UPDATE SET
          media_type = excluded.media_type, content_length = excluded.content_length,
          content_hash = excluded.content_hash, kind = excluded.kind, file_name = excluded.file_name
      `).run(draftId, id, completion.mediaType, length, contentHash, draftId, completion.kind,
        completion.kind === "file" ? completion.name : null);
      db.prepare("UPDATE presentation_drafts SET revision = ? WHERE id = ?")
        .run(this.nextRevision(), draftId);
    })();
    return this.read();
  }

  private requireDatabase() {
    if (!this.database) throw new Error("Presentation database is not ready.");
    return this.database;
  }

  private nextRevision() {
    const db = this.requireDatabase();
    db.prepare("UPDATE presentation_metadata SET revision = revision + 1 WHERE id = 'singleton'").run();
    return (db.prepare("SELECT revision FROM presentation_metadata WHERE id = 'singleton'")
      .pluck().get() as number);
  }

  private draft(id: string) {
    return this.requireDatabase().prepare("SELECT * FROM presentation_drafts WHERE id = ?").get(id) as DraftRow | undefined;
  }

  private selection(json: string) {
    const selection = readComposerProfileSelection(JSON.parse(json));
    if (!selection) this.options.onDiagnostic?.("Saved draft selection was unreadable and reset to the default.");
    return selection ?? fallbackSelection;
  }

  private registerLocations(input: Extract<PresentationMutation, { kind: "registerLocations" }>) {
    const db = this.requireDatabase();
    const now = Date.now();
    const priorDaemon = db.prepare("SELECT hostname FROM presentation_daemons WHERE id = ?")
      .get(input.daemonId) as { hostname: string } | undefined;
    let changed = !priorDaemon || priorDaemon.hostname !== input.hostname;
    let bumped = false;
    db.prepare(`
      INSERT INTO presentation_daemons(id, hostname, last_seen_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET hostname = excluded.hostname, last_seen_at = excluded.last_seen_at
    `).run(input.daemonId, input.hostname, now);
    for (const location of input.catalog.data) {
      // `daemon` is daemon-local: qualify it so every daemon is its own logical project.
      const daemonProject = location.project.kind === "daemon";
      const key = daemonProject ? `daemon://${input.daemonId}` : location.identityKey;
      const existing = db.prepare("SELECT id, label FROM presentation_projects WHERE match_key = ?")
        .get(key) as { id: string; label: string } | undefined;
      const priorLocation = db.prepare(`
        SELECT * FROM presentation_locations WHERE daemon_id = ? AND project_id = ?
      `).get(input.daemonId, location.project.id) as LocationRow | undefined;
      const logicalId = existing?.id ?? randomUUID();
      const label = daemonProject ? input.hostname
        : location.identityKey.startsWith("remote://") && !location.identityKey.startsWith("remote://file:")
          ? location.identityKey.slice("remote://".length) : location.project.rootPath;
      if (!existing) db.prepare("INSERT INTO presentation_projects(id, match_key, label) VALUES (?, ?, ?)")
        .run(logicalId, key, label);
      else if (daemonProject && existing.label !== label) {
        // A daemon project is named after its host, so follow hostname changes.
        db.prepare("UPDATE presentation_projects SET label = ? WHERE id = ?").run(label, logicalId);
        changed = true;
      }
      changed ||= !priorLocation || priorLocation.logical_project_id !== logicalId
        || priorLocation.identity_key !== key
        || priorLocation.name !== location.project.name
        || priorLocation.root_path !== location.project.rootPath;
      db.prepare(`
        INSERT INTO presentation_locations
          (daemon_id, project_id, logical_project_id, identity_key, name, root_path, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(daemon_id, project_id) DO UPDATE SET
          logical_project_id = excluded.logical_project_id, identity_key = excluded.identity_key,
          name = excluded.name, root_path = excluded.root_path, observed_at = excluded.observed_at
      `).run(input.daemonId, location.project.id, logicalId, key,
        location.project.name, location.project.rootPath, now);
      const displaced = db.prepare(`
        SELECT count(*) FROM presentation_drafts
        WHERE daemon_id = ? AND project_id = ? AND logical_project_id <> ?
          AND phase IN ('unsent', 'importing')
      `).pluck().get(input.daemonId, location.project.id, logicalId) as number;
      if (displaced) changed = true;
      const revision = displaced ? this.nextRevision() : 0;
      bumped ||= displaced > 0;
      db.prepare(`
        UPDATE presentation_drafts SET logical_project_id = ?, revision = ?
        WHERE daemon_id = ? AND project_id = ? AND logical_project_id <> ? AND phase IN ('unsent', 'importing')
      `).run(logicalId, revision,
        input.daemonId, location.project.id, logicalId);
    }
    bumped = this.mergeFolderlessProjects() || bumped;
    if (changed && !bumped) this.nextRevision();
  }

  /**
   * A project whose every folder re-keyed to another identity is an empty shell. With one successor (the owner of every
   * folder its rows still name), its drafts, layout, hidden folders and layout receipts move there; with nothing left
   * referring to it, it goes. Ambiguous shells stay for the projection to hide. Returns whether the revision moved.
   */
  private mergeFolderlessProjects() {
    const db = this.requireDatabase();
    const shells = db.prepare(`
      SELECT id FROM presentation_projects p
      WHERE NOT EXISTS (SELECT 1 FROM presentation_locations l WHERE l.logical_project_id = p.id)
    `).pluck().all() as string[];
    if (!shells.length) return false;
    const successors = db.prepare(`
      SELECT DISTINCT l.logical_project_id FROM presentation_locations l JOIN (
        SELECT daemon_id, project_id FROM presentation_drafts WHERE logical_project_id = @shell
        UNION SELECT daemon_id, project_id FROM presentation_hidden_locations WHERE logical_project_id = @shell
        UNION SELECT daemon_id, project_id FROM presentation_layout_members
          WHERE logical_project_id = @shell AND kind = 'thread'
      ) named ON named.daemon_id = l.daemon_id AND named.project_id = l.project_id
    `).pluck();
    const referenced = db.prepare(`
      SELECT EXISTS (SELECT 1 FROM presentation_drafts WHERE logical_project_id = @shell)
        OR EXISTS (SELECT 1 FROM presentation_folders WHERE logical_project_id = @shell)
        OR EXISTS (SELECT 1 FROM presentation_layout_members WHERE logical_project_id = @shell)
        OR EXISTS (SELECT 1 FROM presentation_hidden_locations WHERE logical_project_id = @shell)
    `).pluck();
    let revision: number | null = null;
    for (const shell of shells) {
      const owners = successors.all({ shell }) as string[];
      if (owners.length === 1) {
        revision ??= this.nextRevision();
        this.mergeProject(shell, owners[0]!, revision);
      } else if (!referenced.get({ shell })) {
        revision ??= this.nextRevision();
        db.prepare("DELETE FROM presentation_projects WHERE id = ?").run(shell);
      }
    }
    return revision !== null;
  }

  /** Move every row a project owns onto `successor`, project layout after the successor's own, then drop the project. */
  private mergeProject(shell: string, successor: string, revision: number) {
    const db = this.requireDatabase();
    const ids = { shell, successor, revision };
    for (const table of ["presentation_folders", "presentation_layout_members"] as const) {
      const offset = db.prepare(`
        SELECT COALESCE(MAX(position) + 1, 0) FROM ${table} WHERE scope = 'project' AND logical_project_id = @successor
      `).pluck().get(ids) as number;
      db.prepare(`
        UPDATE ${table} SET logical_project_id = @successor, position = position + @offset, revision = @revision
        WHERE scope = 'project' AND logical_project_id = @shell
      `).run({ ...ids, offset });
      db.prepare(`UPDATE ${table} SET logical_project_id = @successor, revision = @revision WHERE logical_project_id = @shell`)
        .run(ids);
    }
    db.prepare("UPDATE presentation_drafts SET logical_project_id = @successor, revision = @revision WHERE logical_project_id = @shell")
      .run(ids);
    db.prepare(`
      INSERT OR IGNORE INTO presentation_hidden_locations(logical_project_id, daemon_id, project_id)
      SELECT @successor, daemon_id, project_id FROM presentation_hidden_locations WHERE logical_project_id = @shell
    `).run({ shell, successor });
    db.prepare("DELETE FROM presentation_hidden_locations WHERE logical_project_id = ?").run(shell);
    db.prepare("UPDATE presentation_import_receipts SET target_id = @successor WHERE source_kind = 'layout' AND target_id = @shell")
      .run({ shell, successor });
    db.prepare("DELETE FROM presentation_projects WHERE id = ?").run(shell);
  }

  private requireTarget(target: { daemonId: string; projectId: string }, logicalProjectId: string) {
    const row = this.requireDatabase().prepare(`
      SELECT * FROM presentation_locations WHERE daemon_id = ? AND project_id = ?
    `).get(target.daemonId, target.projectId) as LocationRow | undefined;
    if (!row || row.logical_project_id !== logicalProjectId) {
      throw new Error("Draft target is not a location of the selected project.");
    }
    return row;
  }

  private putDraft(input: Extract<PresentationMutation, { kind: "putDraft" }>) {
    const db = this.requireDatabase();
    const draft = PresentationDraftInputSchema.parse(input.draft);
    this.requireTarget(draft.target, draft.logicalProjectId);
    const previous = this.draft(draft.id);
    const referencesChanged = draft.references !== undefined
      && !areDeeplyEqual(this.readReferences(draft.id).get(draft.id) ?? [], draft.references);
    if (previous?.phase === "unsent" && previous.logical_project_id === draft.logicalProjectId
      && previous.daemon_id === draft.target.daemonId && previous.project_id === draft.target.projectId
      && previous.prompt === draft.prompt && !referencesChanged
      && areDeeplyEqual(this.selection(previous.selection_json), draft.selection)) return;
    if (input.expectedRevision === null ? Boolean(previous) : previous?.revision !== input.expectedRevision) {
      throw new Error("Draft changed in another browser.");
    }
    if (previous && previous.phase !== "unsent"
      && (previous.phase !== "deleted" || previous.launch_id)) {
      throw new Error("Draft is already submitting or closed.");
    }
    const placement = previous?.phase === "unsent" ? undefined : input.placement;
    if (placement && !db.prepare(`
      SELECT 1 FROM presentation_folders WHERE id = ? AND scope = 'project' AND logical_project_id = ?
    `).get(placement.folderId, draft.logicalProjectId)) {
      throw new Error("The draft folder no longer belongs to this project.");
    }
    const selectionJson = JSON.stringify(draft.selection);
    const revision = this.nextRevision();
    db.prepare(`
      INSERT INTO presentation_drafts
        (id, logical_project_id, daemon_id, project_id, prompt, selection_json, phase,
          launch_id, accepted_thread_id, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'unsent', NULL, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        logical_project_id = excluded.logical_project_id, daemon_id = excluded.daemon_id,
        project_id = excluded.project_id, prompt = excluded.prompt,
        selection_json = excluded.selection_json, phase = 'unsent', revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(draft.id, draft.logicalProjectId, draft.target.daemonId, draft.target.projectId,
      draft.prompt, selectionJson, revision, draft.updatedAt);
    if (draft.references !== undefined && (referencesChanged || !previous || previous.phase !== "unsent")) {
      this.replaceReferences(draft.id, draft.references);
    }
    if (placement) {
      const first = db.prepare(`
        SELECT MIN(position) AS position FROM presentation_layout_members
        WHERE scope = 'project' AND logical_project_id = ? AND folder_id = ?
      `).get(draft.logicalProjectId, placement.folderId) as { position: number | null };
      const position = first.position ?? 0;
      db.prepare(`
        UPDATE presentation_layout_members SET position = position + 1, revision = ?
        WHERE scope = 'project' AND logical_project_id = ? AND position >= ?
      `).run(revision, draft.logicalProjectId, position);
      db.prepare(`
        INSERT INTO presentation_layout_members
          (id, scope, logical_project_id, folder_id, kind, draft_id, daemon_id, project_id, thread_id, position, revision)
        VALUES (?, 'project', ?, ?, 'draft', ?, NULL, NULL, NULL, ?, ?)
      `).run(randomUUID(), draft.logicalProjectId, placement.folderId, draft.id, position, revision);
      db.prepare("UPDATE presentation_drafts SET pinned = ?, snoozed = ? WHERE id = ?")
        .run(placement.priority === "pinned" ? 1 : 0, placement.priority === "snoozed" ? 1 : 0, draft.id);
    }
    if (!previous || previous.daemon_id === draft.target.daemonId
      && previous.project_id === draft.target.projectId
      && !areDeeplyEqual(this.selection(previous.selection_json), draft.selection)) {
      db.prepare(`
        INSERT INTO presentation_new_thread_defaults(daemon_id, project_id, selection_json, revision)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(daemon_id, project_id) DO UPDATE SET
          selection_json = excluded.selection_json, revision = excluded.revision
      `).run(draft.target.daemonId, draft.target.projectId, selectionJson, revision);
    }
  }

  private setDraftPriority(input: Extract<PresentationMutation, { kind: "setDraftPriority" }>) {
    const draft = this.draft(input.draftId);
    if (!draft || draft.phase !== "unsent" || draft.revision !== input.expectedRevision) {
      throw new Error("Draft changed before its priority could be saved.");
    }
    if (Boolean(draft.pinned) === input.pinned && Boolean(draft.snoozed) === input.snoozed) return;
    this.requireDatabase().prepare(`
      UPDATE presentation_drafts SET pinned = ?, snoozed = ?, revision = ? WHERE id = ?
    `).run(input.pinned ? 1 : 0, input.snoozed ? 1 : 0, this.nextRevision(), input.draftId);
  }

  /** Normalized as a thread title, so a launched draft's thread keeps it unchanged. */
  private setDraftTitle(input: Extract<PresentationMutation, { kind: "setDraftTitle" }>) {
    const title = normalizeThreadTitle(input.title);
    if (!title) throw new Error("A non-empty draft title is required.");
    const draft = this.draft(input.draftId);
    if (!draft || draft.phase !== "unsent" || draft.revision !== input.expectedRevision) {
      throw new Error("Draft changed before its title could be saved.");
    }
    if (draft.title === title) return;
    this.requireDatabase().prepare("UPDATE presentation_drafts SET title = ?, revision = ? WHERE id = ?")
      .run(title, this.nextRevision(), input.draftId);
  }

  private setThreadSnoozes(input: Extract<PresentationMutation, { kind: "setThreadSnoozes" }>) {
    const db = this.requireDatabase();
    const current = new Map(this.readThreadSnoozes(db).map(snooze => [snooze.threadId, snooze]));
    const put = input.put.filter(snooze => !areDeeplyEqual(current.get(snooze.threadId), snooze));
    const wake = input.wake.filter(threadId => current.has(threadId) && !input.put.some(snooze => snooze.threadId === threadId));
    if (!put.length && !wake.length) return;
    const remove = db.prepare("DELETE FROM presentation_thread_snoozes WHERE thread_id = ?");
    const insert = db.prepare(`
      INSERT INTO presentation_thread_snoozes(thread_id, basis_lifecycle_kind, basis_turn_id, basis_questionnaire_key)
      VALUES (?, ?, ?, ?)
    `);
    const insertTarget = db.prepare(`
      INSERT INTO presentation_thread_snooze_targets(source_thread_id, target_thread_id, target_project_id, title)
      VALUES (?, ?, ?, ?)
    `);
    for (const threadId of wake) remove.run(threadId);
    for (const snooze of put) {
      remove.run(snooze.threadId);
      insert.run(snooze.threadId, snooze.basis.lifecycleKind, snooze.basis.turnId, snooze.basis.questionnaireKey);
      for (const target of snooze.targets) {
        insertTarget.run(snooze.threadId, target.threadId, target.projectId, target.title);
      }
    }
    this.nextRevision();
  }

  /** Unchanged pins publish no revision. */
  private setThreadPins(input: Extract<PresentationMutation, { kind: "setThreadPins" }>) {
    const db = this.requireDatabase();
    const pin = db.prepare("INSERT OR IGNORE INTO presentation_thread_pins(thread_id) VALUES (?)");
    const unpin = db.prepare("DELETE FROM presentation_thread_pins WHERE thread_id = ?");
    const changed = input.pin.reduce((count, threadId) => count + pin.run(threadId).changes, 0)
      + input.unpin.reduce((count, threadId) => count + unpin.run(threadId).changes, 0);
    if (changed) this.nextRevision();
  }

  /**
   * Hide or show folders of one logical project for this app. Targets registered to another project are rejected;
   * unregistered (observed) targets are accepted. At least one registered folder must stay visible, so the project
   * keeps a sidebar row to undo from.
   */
  private setLocationsHidden(input: Extract<PresentationMutation, { kind: "setLocationsHidden" }>) {
    const db = this.requireDatabase();
    const project = db.prepare("SELECT match_key FROM presentation_projects WHERE id = ?")
      .get(input.logicalProjectId) as { match_key: string } | undefined;
    if (!project) throw new Error("Project no longer exists.");
    if (input.hidden && isDaemonOwnedProject(project.match_key)) {
      throw new Error("Each daemon's own Workbench folder always stays visible.");
    }
    const owner = db.prepare("SELECT logical_project_id FROM presentation_locations WHERE daemon_id = ? AND project_id = ?");
    for (const target of input.targets) {
      const row = owner.get(target.daemonId, target.projectId) as { logical_project_id: string } | undefined;
      if (row && row.logical_project_id !== input.logicalProjectId) throw new Error("Folder belongs to another project.");
    }
    const exists = db.prepare(`
      SELECT 1 FROM presentation_hidden_locations WHERE logical_project_id = ? AND daemon_id = ? AND project_id = ?
    `);
    const changes = input.targets.filter(target =>
      Boolean(exists.get(input.logicalProjectId, target.daemonId, target.projectId)) !== input.hidden);
    if (!changes.length) return;
    const write = input.hidden
      ? db.prepare("INSERT INTO presentation_hidden_locations(logical_project_id, daemon_id, project_id) VALUES (?, ?, ?)")
      : db.prepare("DELETE FROM presentation_hidden_locations WHERE logical_project_id = ? AND daemon_id = ? AND project_id = ?");
    for (const target of changes) write.run(input.logicalProjectId, target.daemonId, target.projectId);
    const visible = db.prepare(`
      SELECT count(*) FROM presentation_locations l WHERE l.logical_project_id = ? AND NOT EXISTS (
        SELECT 1 FROM presentation_hidden_locations h
        WHERE h.logical_project_id = l.logical_project_id AND h.daemon_id = l.daemon_id AND h.project_id = l.project_id
      )
    `).pluck().get(input.logicalProjectId) as number;
    if (input.hidden && !visible) throw new Error("A project must keep at least one visible folder.");
    this.nextRevision();
  }

  private deleteDraft(input: Extract<PresentationMutation, { kind: "deleteDraft" }>) {
    const db = this.requireDatabase();
    const draft = this.draft(input.draftId);
    if (!draft || draft.revision !== input.expectedRevision) throw new Error("Draft changed in another browser.");
    if (draft.phase === "deleted") return;
    const revision = this.nextRevision();
    db.prepare("UPDATE presentation_drafts SET phase = 'deleted', revision = ? WHERE id = ?")
      .run(revision, input.draftId);
    db.prepare("DELETE FROM presentation_layout_members WHERE draft_id = ?").run(input.draftId);
    this.replaceHomeFolderMember(db, input.draftId, null);
    if (!draft.launch_id) {
      db.prepare("DELETE FROM presentation_draft_attachments WHERE draft_id = ?").run(input.draftId);
      db.prepare("DELETE FROM presentation_attachment_chunks WHERE draft_id = ?").run(input.draftId);
      this.replaceReferences(input.draftId, []);
    }
  }

  private deleteAttachment(input: Extract<PresentationMutation, { kind: "deleteAttachment" }>) {
    const db = this.requireDatabase();
    const draft = this.draft(input.draftId);
    if (!draft || draft.phase !== "unsent" || draft.revision !== input.expectedRevision) {
      throw new Error("Draft changed before attachment removal.");
    }
    const removed = db.prepare("DELETE FROM presentation_draft_attachments WHERE draft_id = ? AND id = ?")
      .run(input.draftId, input.attachmentId).changes;
    db.prepare("DELETE FROM presentation_attachment_chunks WHERE draft_id = ? AND attachment_id = ?")
      .run(input.draftId, input.attachmentId);
    if (removed) db.prepare("UPDATE presentation_drafts SET revision = ? WHERE id = ?")
      .run(this.nextRevision(), input.draftId);
  }

  private putProjectFileAttachment(input: Extract<PresentationMutation, { kind: "putProjectFileAttachment" }>) {
    const db = this.requireDatabase();
    const draft = this.draft(input.draftId);
    if (!draft || draft.phase !== "unsent" || draft.revision !== input.expectedRevision) {
      throw new Error("Draft changed before the project file was attached.");
    }
    const { id, name, path: filePath, bytes } = input.attachment;
    db.prepare(`
      INSERT INTO presentation_draft_attachments(draft_id, id, media_type, content_length, content_hash, position, kind, file_name, file_path)
      VALUES (?, ?, '', ?, '', (SELECT COALESCE(MAX(position), -1) + 1 FROM presentation_draft_attachments WHERE draft_id = ?), 'projectFile', ?, ?)
      ON CONFLICT(draft_id, id) DO NOTHING
    `).run(input.draftId, id, bytes, input.draftId, name, filePath);
    db.prepare("UPDATE presentation_drafts SET revision = ? WHERE id = ?").run(this.nextRevision(), input.draftId);
  }

  private reserveLaunch(input: Extract<PresentationMutation, { kind: "reserveLaunch" }>) {
    const draft = this.draft(input.draftId);
    if (!draft || draft.phase !== "unsent" || draft.revision !== input.expectedRevision) {
      throw new Error("Draft is no longer ready to launch.");
    }
    // The reservation also records the resolved selection: the durable launch intent must not
    // re-resolve differently on retry, and the accepted receipt needs the applied identity.
    // Sending is the draft's latest activity, so it lists where its new working thread will.
    this.requireDatabase().prepare(`
      UPDATE presentation_drafts SET phase = 'submitting', launch_id = ?, selection_json = ?, revision = ?, updated_at = ?
      WHERE id = ?
    `).run(input.launchId, JSON.stringify(input.selection), this.nextRevision(), Date.now(), input.draftId);
  }

  /** Only the owning, still-submitting reservation reopens or is discarded; accepted launches keep their receipt. */
  private releaseLaunch(input: Extract<PresentationMutation, { kind: "releaseLaunch" }>) {
    const db = this.requireDatabase();
    const draft = this.draft(input.draftId);
    if (draft?.phase !== "submitting" || draft.launch_id !== input.launchId) return;
    db.prepare(`UPDATE presentation_drafts SET phase = ?, launch_id = NULL, revision = ? WHERE id = ?`)
      .run(input.discard ? "deleted" : "unsent", this.nextRevision(), input.draftId);
    if (!input.discard) return;
    db.prepare("DELETE FROM presentation_layout_members WHERE draft_id = ?").run(input.draftId);
    db.prepare("DELETE FROM presentation_draft_attachments WHERE draft_id = ?").run(input.draftId);
    db.prepare("DELETE FROM presentation_attachment_chunks WHERE draft_id = ?").run(input.draftId);
    this.replaceReferences(input.draftId, []);
  }

  private completeLaunch(input: Extract<PresentationMutation, { kind: "completeLaunch" }>) {
    const db = this.requireDatabase();
    const draft = this.draft(input.draftId);
    if (!draft || draft.launch_id !== input.launchId) throw new Error("Launch does not own this draft.");
    if (draft.accepted_thread_id) {
      if (draft.accepted_thread_id !== input.threadId) throw new Error("Launch accepted a different thread.");
      return;
    }
    const revision = this.nextRevision();
    db.prepare(`
      UPDATE presentation_drafts SET phase = CASE WHEN phase = 'deleted' THEN 'deleted' ELSE 'accepted' END,
        accepted_thread_id = ?, revision = ? WHERE id = ?
    `).run(input.threadId, revision, input.draftId);
    if (draft.phase !== "deleted") db.prepare(`
      UPDATE presentation_layout_members SET kind = 'thread', draft_id = NULL,
        daemon_id = ?, project_id = ?, thread_id = ?, revision = ? WHERE draft_id = ?
    `).run(draft.daemon_id, draft.project_id, input.threadId, revision, input.draftId);
    this.replaceHomeFolderMember(db, input.draftId, draft.phase === "deleted" ? null : input.threadId);
    db.prepare("DELETE FROM presentation_draft_attachments WHERE draft_id = ?").run(input.draftId);
    db.prepare("DELETE FROM presentation_attachment_chunks WHERE draft_id = ?").run(input.draftId);
    this.replaceReferences(input.draftId, []);
  }

  /** References by draft id; one draft when given, else every stored draft. */
  private readReferences(draftId?: string) {
    const rows = this.requireDatabase().prepare(`
      SELECT r.draft_id, r.position, r.kind, r.body, f.daemon_id, f.feedback_id, f.category, f.title, f.author, f.thread_label, f.created_at
      FROM presentation_draft_references r
      LEFT JOIN presentation_draft_feedback_references f ON f.draft_id = r.draft_id AND f.position = r.position
      WHERE ? IS NULL OR r.draft_id = ?
      ORDER BY r.draft_id, r.position
    `).all(draftId ?? null, draftId ?? null) as Array<Pick<PresentationRows["references"], "draft_id" | "position" | "kind" | "body">
      & Partial<Omit<PresentationRows["feedbackReferences"], "draft_id" | "position">>>;
    const result = new Map<string, PresentationDraftReference[]>();
    for (const row of rows) {
      const reference: PresentationDraftReference | null = row.kind === "updateIssue" ? { kind: "updateIssue", text: row.body }
        : row.daemon_id && row.feedback_id !== undefined && row.category && row.title && row.author && row.thread_label && row.created_at !== undefined
          ? {
            kind: "feedback", id: row.feedback_id, daemonId: row.daemon_id, category: row.category, title: row.title,
            author: row.author, thread: row.thread_label, createdAt: row.created_at, report: row.body,
          }
          : null;
      if (!reference) {
        this.options.onDiagnostic?.("A stored feedback draft reference has no feedback details; it was skipped.");
        continue;
      }
      result.set(row.draft_id, [...result.get(row.draft_id) ?? [], reference]);
    }
    return result;
  }

  private replaceReferences(draftId: string, references: readonly PresentationDraftReference[]) {
    const db = this.requireDatabase();
    db.prepare("DELETE FROM presentation_draft_references WHERE draft_id = ?").run(draftId);
    const insert = db.prepare("INSERT INTO presentation_draft_references(draft_id, position, kind, body) VALUES (?, ?, ?, ?)");
    const insertFeedback = db.prepare(`
      INSERT INTO presentation_draft_feedback_references
        (draft_id, position, daemon_id, feedback_id, category, title, author, thread_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    references.forEach((reference, position) => {
      insert.run(draftId, position, reference.kind, reference.kind === "feedback" ? reference.report : reference.text);
      if (reference.kind === "feedback") insertFeedback.run(draftId, position, reference.daemonId, reference.id,
        reference.category, reference.title, reference.author, reference.thread, reference.createdAt);
    });
  }

  private saveLayout(input: Extract<PresentationMutation, { kind: "saveLayout" }>) {
    this.saveLayouts({ kind: "saveLayouts", expectedRevision: input.expectedRevision, layouts: [input] });
  }

  private saveLayouts(input: Extract<PresentationMutation, { kind: "saveLayouts" }>) {
    const db = this.requireDatabase();
    if (this.currentRevision(db) !== input.expectedRevision) throw new Error("Layout changed in another browser.");
    const scopes = input.layouts.map(layout => `${layout.scope}:${layout.logicalProjectId ?? ""}`);
    if (new Set(scopes).size !== scopes.length) throw new Error("Layout scope is duplicated.");
    for (const layout of input.layouts) this.replaceLayout(layout);
  }

  private replaceLayout(input: Extract<PresentationMutation, { kind: "saveLayouts" }>["layouts"][number]) {
    const db = this.requireDatabase();
    if ((input.scope === "project") !== (input.logicalProjectId !== null)
      || input.folders.some(folder => folder.scope !== input.scope
      || folder.logicalProjectId !== input.logicalProjectId)
      || input.members.some(member => member.scope !== input.scope
        || member.logicalProjectId !== input.logicalProjectId)) {
      throw new Error("Layout member belongs to another scope.");
    }
    const folderIds = new Set(input.folders.map(folder => folder.id));
    for (const member of input.members) this.validateLayoutMember(member, folderIds);
    const where = "scope = ? AND logical_project_id IS ?";
    db.prepare(`DELETE FROM presentation_layout_members WHERE ${where}`).run(input.scope, input.logicalProjectId);
    db.prepare(`DELETE FROM presentation_folders WHERE ${where}`).run(input.scope, input.logicalProjectId);
    const revision = this.nextRevision();
    const insertFolder = db.prepare(`
      INSERT INTO presentation_folders(id, scope, logical_project_id, title, position, revision)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const folder of input.folders) insertFolder.run(
      folder.id, folder.scope, folder.logicalProjectId, folder.title, folder.position, revision,
    );
    const insertMember = db.prepare(`
      INSERT INTO presentation_layout_members
        (id, scope, logical_project_id, folder_id, kind, draft_id, daemon_id, project_id, thread_id, position, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const member of input.members) insertMember.run(
      member.id, member.scope, member.logicalProjectId, member.folderId, member.kind,
      member.draftId, member.thread?.location.daemonId ?? null,
      member.thread?.location.projectId ?? null, member.thread?.threadId ?? null,
      member.position, revision,
    );
  }

  private importDraft(input: Extract<PresentationMutation, { kind: "importDraft" }>) {
    const db = this.requireDatabase();
    const receipt = this.receipt(input.daemonId, "draft", input.sourceId);
    if (receipt) {
      if (receipt.target_id !== input.draft.id) throw new Error("Import source maps to another draft.");
      if (receipt.source_revision !== input.sourceRevision) this.noteDivergence(
        input.daemonId, "draft", input.sourceId, receipt.source_revision, input.sourceRevision);
      return;
    }
    this.mapSource(input.daemonId, "draft", input.sourceId, input.draft.id, input.sourceRevision);
    const draft = PresentationDraftInputSchema.parse(input.draft);
    this.requireTarget(draft.target, draft.logicalProjectId);
    const existing = this.draft(draft.id);
    if (existing && existing.phase !== "importing") throw new Error("Imported draft ID belongs to another owner.");
    if (existing) {
      if (existing.prompt !== draft.prompt || existing.logical_project_id !== draft.logicalProjectId
        || existing.daemon_id !== draft.target.daemonId || existing.project_id !== draft.target.projectId
        || Boolean(existing.pinned) !== input.pinned || Boolean(existing.snoozed) !== input.snoozed
        || !areDeeplyEqual(this.selection(existing.selection_json), draft.selection)) {
        throw new Error("Imported draft content changed during attachment transfer.");
      }
      return;
    }
    const revision = this.nextRevision();
    db.prepare(`
      INSERT INTO presentation_drafts
        (id, logical_project_id, daemon_id, project_id, prompt, selection_json, phase,
          launch_id, accepted_thread_id, revision, updated_at, pinned, snoozed)
      VALUES (?, ?, ?, ?, ?, ?, 'importing', NULL, NULL, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        prompt = excluded.prompt, selection_json = excluded.selection_json,
        revision = excluded.revision, updated_at = excluded.updated_at
    `).run(draft.id, draft.logicalProjectId, draft.target.daemonId, draft.target.projectId,
      draft.prompt, JSON.stringify(draft.selection), revision, draft.updatedAt,
      input.pinned ? 1 : 0, input.snoozed ? 1 : 0);
    // Expected attachment metadata is retained until every content digest is checked.
    db.prepare("DELETE FROM presentation_import_attachments WHERE daemon_id = ? AND source_id = ?")
      .run(input.daemonId, input.sourceId);
    for (const attachment of input.attachments) {
      db.prepare(`
        INSERT INTO presentation_import_attachments
          (daemon_id, source_id, attachment_id, draft_id, media_type, content_hash, source_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(input.daemonId, input.sourceId, attachment.id, draft.id,
        attachment.mediaType, attachment.contentHash, input.sourceRevision);
    }
  }

  private finishImportDraft(input: Extract<PresentationMutation, { kind: "finishImportDraft" }>) {
    const db = this.requireDatabase();
    const mapping = this.sourceMapping(input.daemonId, "draft", input.sourceId);
    if (mapping?.target_id !== input.draftId || mapping.source_revision !== input.sourceRevision) {
      throw new Error("Import source maps to another draft.");
    }
    if (this.receipt(input.daemonId, "draft", input.sourceId)) return;
    const draft = this.draft(input.draftId);
    if (!draft || draft.phase !== "importing") throw new Error("Imported draft is not ready.");
    const expected = db.prepare(`
      SELECT attachment_id, content_hash, source_revision FROM presentation_import_attachments
      WHERE daemon_id = ? AND source_id = ?
    `).all(input.daemonId, input.sourceId) as Array<{ attachment_id: string; content_hash: string; source_revision: number }>;
    for (const item of expected) {
      if (item.source_revision !== input.sourceRevision) throw new Error("Import source revision changed.");
      const content = db.prepare(`
        SELECT content_hash FROM presentation_draft_attachments WHERE draft_id = ? AND id = ?
      `).get(input.draftId, item.attachment_id) as { content_hash: string } | undefined;
      if (content?.content_hash !== item.content_hash) throw new Error("Imported attachment content is incomplete.");
    }
    const revision = this.nextRevision();
    db.prepare("UPDATE presentation_drafts SET phase = 'unsent', revision = ? WHERE id = ?")
      .run(revision, input.draftId);
    db.prepare("DELETE FROM presentation_import_attachments WHERE daemon_id = ? AND source_id = ?")
      .run(input.daemonId, input.sourceId);
    db.prepare(`
      INSERT INTO presentation_import_receipts(daemon_id, source_kind, source_id, target_id, source_revision)
      VALUES (?, 'draft', ?, ?, ?)
    `).run(input.daemonId, input.sourceId, input.draftId, input.sourceRevision);
  }

  private receipt(daemonId: string, kind: string, sourceId: string) {
    return this.requireDatabase().prepare(`
      SELECT * FROM presentation_import_receipts
      WHERE daemon_id = ? AND source_kind = ? AND source_id = ?
    `).get(daemonId, kind, sourceId) as ReceiptRow | undefined;
  }

  private sourceMapping(daemonId: string, kind: "draft", sourceId: string) {
    return this.requireDatabase().prepare(`
      SELECT target_id, source_revision FROM presentation_source_mappings
      WHERE daemon_id = ? AND source_kind = ? AND source_id = ?
    `).get(daemonId, kind, sourceId) as { target_id: string; source_revision: number | null } | undefined;
  }

  private mapSource(daemonId: string, kind: "draft",
    sourceId: string, targetId: string, sourceRevision: number) {
    const existing = this.sourceMapping(daemonId, kind, sourceId);
    if (existing && (existing.target_id !== targetId || existing.source_revision !== sourceRevision)) {
      throw new Error("Import source revision or target changed during transfer.");
    }
    if (existing) return;
    this.requireDatabase().prepare(`
      INSERT INTO presentation_source_mappings(daemon_id, source_kind, source_id, target_id, source_revision)
      VALUES (?, ?, ?, ?, ?)
    `).run(daemonId, kind, sourceId, targetId, sourceRevision);
  }

  private validateLayoutMember(member: {
    scope: "project" | "home" | "pinned";
    logicalProjectId: string | null;
    folderId: string | null;
    kind: "draft" | "thread";
    draftId: string | null;
    thread: { location: { daemonId: string; projectId: string }; threadId: string } | null;
  }, folderIds: ReadonlySet<string>) {
    if (member.folderId && !folderIds.has(member.folderId)) {
      throw new Error("Layout folder membership is unresolved.");
    }
    if (member.kind === "draft") {
      if (!member.draftId || member.thread) throw new Error("Layout draft membership is invalid.");
      const draft = this.draft(member.draftId);
      if (!draft || draft.phase !== "unsent" && draft.phase !== "submitting") {
        throw new Error("Layout draft membership is unresolved.");
      }
      if (member.scope === "project" && draft.logical_project_id !== member.logicalProjectId) {
        throw new Error("Layout draft belongs to another project.");
      }
      return;
    }
    if (member.draftId || !member.thread) throw new Error("Layout thread address is invalid.");
    const location = this.requireDatabase().prepare(`
      SELECT logical_project_id FROM presentation_locations
      WHERE daemon_id = ? AND project_id = ?
    `).get(member.thread.location.daemonId, member.thread.location.projectId) as
      { logical_project_id: string } | undefined;
    if (!location) throw new Error("Layout thread location is unavailable.");
    if (member.scope === "project" && location.logical_project_id !== member.logicalProjectId) {
      throw new Error("Layout thread belongs to another project.");
    }
  }

  private noteDivergence(daemonId: string, sourceKind: "draft", sourceId: string,
    importedRevision: number, latestRevision: number) {
    if (latestRevision <= importedRevision) return;
    const recorded = this.requireDatabase().prepare(`
      SELECT latest_revision FROM presentation_source_divergences
      WHERE daemon_id = ? AND source_kind = ? AND source_id = ?
    `).get(daemonId, sourceKind, sourceId) as { latest_revision: number } | undefined;
    if (recorded && recorded.latest_revision >= latestRevision) return;
    this.requireDatabase().prepare(`
      INSERT INTO presentation_source_divergences
        (daemon_id, source_kind, source_id, imported_revision, latest_revision)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(daemon_id, source_kind, source_id) DO UPDATE SET
        latest_revision = MAX(latest_revision, excluded.latest_revision)
    `).run(daemonId, sourceKind, sourceId, importedRevision, latestRevision);
    this.nextRevision();
    this.options.onDiagnostic?.("Legacy presentation source changed after app import.");
  }
}

function freezeDeeply<Value>(value: Value): Value {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) freezeDeeply(nested);
  }
  return value;
}
