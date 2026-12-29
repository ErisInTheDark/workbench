/*
 * Exports:
 * - WorkbenchClientStateProjectionChange: one domain upsert or deletion projected from relational app-state rows.
 * - projectWorkbenchClientStateRows: project schema-conformed relational rows into browser domain changes.
 * - workbenchClientStateRecordIdentity: derive the stable identity of one projected domain record.
 */
import type {
  WorkbenchClientStateIdentity,
  WorkbenchClientStateRecord,
  WorkbenchClientStateRows,
  WorkbenchFileDraftHistory,
  WorkbenchFileDraftHistoryFrame,
  WorkbenchGlobalPreference,
  WorkbenchLogicalProjectPreference,
  WorkbenchProjectPreference,
  WorkbenchSidebarPreference,
} from "./workbench-client-state.ts";
import type { WorkbenchThreadComposerAttachmentDraft } from "../types.ts";
import { LogicalProjectIdSchema } from "../workbench/identity.ts";
import { ProjectLocationReferenceSchema } from "../workbench/project/project-location.ts";
import reportClientSchemaError from "../workbench/report-client-schema-error.ts";
import type { PresentationDraftReference } from "./workbench-presentation-state.ts";

export type WorkbenchClientStateProjectionChange =
  | { change: "delete"; identity: WorkbenchClientStateIdentity; revision: number }
  | { change: "upsert"; record: WorkbenchClientStateRecord; revision: number };

type DraftAttachmentRow = Pick<WorkbenchClientStateRows["composerDraftAttachments"][number],
  "url" | "kind" | "media_type" | "file_name" | "file_path" | "bytes">;

/** A row the kind CHECK should have refused drops only itself. */
function draftAttachment(id: string, row: DraftAttachmentRow): WorkbenchThreadComposerAttachmentDraft[] {
  if (row.kind === "image") return [{ id, url: row.url }];
  if (row.kind === "file" && row.file_name !== null && row.bytes !== null && row.media_type !== null) {
    return [{ id, kind: "file", url: row.url, name: row.file_name, bytes: row.bytes, mediaType: row.media_type }];
  }
  if (row.kind === "projectFile" && row.file_name !== null && row.file_path !== null && row.bytes !== null) {
    return [{ id, kind: "projectFile", name: row.file_name, path: row.file_path, bytes: row.bytes }];
  }
  console.warn(`Dropped draft attachment ${id.slice(0, 64)}: it is missing its ${row.kind} fields.`);
  return [];
}

function scalarValue(row: {
  key: string;
  boolean_value?: number | null;
  integer_value?: number | null;
  text_value?: string | null;
}) {
  if (row.boolean_value !== undefined && row.boolean_value !== null) return row.boolean_value === 1;
  if (row.integer_value !== undefined && row.integer_value !== null) {
    // Before fixed-point storage, 1rem was the only supported size SQLite could save.
    return row.key === "editorFontSize" && row.integer_value !== 1
      ? row.integer_value / 100
      : row.integer_value;
  }
  if (row.text_value !== undefined && row.text_value !== null) return row.text_value;
  throw new Error("Live app preference row has no value.");
}

export function workbenchClientStateRecordIdentity(
  record: WorkbenchClientStateRecord,
): WorkbenchClientStateIdentity {
  switch (record.kind) {
    case "modelPreference": return { kind: record.kind, harness: record.harness, modelId: record.modelId };
    case "modelGroupDisclosure": return { kind: record.kind, groupId: record.groupId };
    case "hiddenLimitAllowance": return record;
    case "foldedProjectFolder": return record;
    case "globalPreference": return { key: record.preference.key, kind: record.kind };
    case "logicalProjectPreference": return { key: record.preference.key, kind: record.kind,
      logicalProjectId: record.logicalProjectId };
    case "projectPreference": return { daemonRegistrationId: record.daemonRegistrationId, key: record.preference.key, kind: record.kind, projectId: record.projectId };
    case "sidebarPreference": return { daemonRegistrationId: record.daemonRegistrationId, key: record.preference.key, kind: record.kind, projectId: record.projectId };
    case "sidebarFolder": return { daemonRegistrationId: record.daemonRegistrationId, folderId: record.folderId, kind: record.kind, projectId: record.projectId, scope: record.scope };
    case "expandedDirectory": return { daemonRegistrationId: record.daemonRegistrationId, kind: record.kind, path: record.path, projectId: record.projectId };
    case "fileDraft": return { daemonRegistrationId: record.daemonRegistrationId, kind: record.kind, path: record.path, projectId: record.projectId };
    case "composerDraft": return { daemonRegistrationId: record.daemonRegistrationId, kind: record.kind, projectId: record.projectId, threadId: record.threadId };
    case "questionnaireDraft": return { daemonRegistrationId: record.daemonRegistrationId, kind: record.kind, projectId: record.projectId, requestKey: record.requestKey, threadId: record.threadId };
    case "lastProjectSelection": return { kind: record.kind };
    case "lastLaunchTarget": return { kind: record.kind };
    case "viewDock": return { kind: record.kind, view: record.view };
  }
}

export function projectWorkbenchClientStateRows(
  rows: WorkbenchClientStateRows,
): WorkbenchClientStateProjectionChange[] {
  const changes: WorkbenchClientStateProjectionChange[] = [];
  const add = (
    revision: number,
    deleted: number,
    record: WorkbenchClientStateRecord,
    identity = workbenchClientStateRecordIdentity(record),
  ) => {
    changes.push(deleted
      ? { change: "delete", identity, revision }
      : { change: "upsert", record, revision });
  };
  const remove = (revision: number, identity: WorkbenchClientStateIdentity) => {
    changes.push({ change: "delete", identity, revision });
  };

  for (const row of rows.modelPreferences) {
    add(row.revision, row.deleted, {
      kind: "modelPreference", harness: row.harness, modelId: row.model_id, favourite: row.favourite === 1,
    });
  }
  for (const row of rows.modelGroupDisclosures) {
    add(row.revision, row.deleted, {
      kind: "modelGroupDisclosure", groupId: row.group_id, open: row.open === 1,
    });
  }
  for (const row of rows.hiddenLimitAllowances) {
    add(row.revision, row.deleted, { kind: "hiddenLimitAllowance", harness: row.harness, models: row.models });
  }
  for (const row of rows.foldedProjectFolders) {
    add(row.revision, row.deleted, { kind: "foldedProjectFolder",
      folder: ProjectLocationReferenceSchema.parse({ daemonId: row.daemon_id, projectId: row.project_id }) });
  }
  for (const row of rows.viewDocks) {
    add(row.revision, row.deleted, {
      kind: "viewDock", view: row.view,
      value: { tabs: row.tabs, open: row.open === 1, edge: row.edge, mode: row.mode, width: row.width, height: row.height },
    });
  }
  const byPosition = <Row extends { position: number }>(left: Row, right: Row) => left.position - right.position;
  const globalMarkTags = [...rows.globalMarkTags].sort(byPosition).map(({ color, name }) => ({ color, name }));
  const globalThreadHiddenDetails = rows.globalThreadHiddenDetails.map(({ detail, status, surface }) => ({ detail, status, surface }));
  for (const row of rows.globalPreferences) {
    const identity = { key: row.key, kind: "globalPreference" as const };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      kind: "globalPreference",
      preference: row.key === "markTags"
        ? { key: row.key, value: globalMarkTags }
        : row.key === "threadDetailsHidden"
          ? { key: row.key, value: globalThreadHiddenDetails }
          : { key: row.key, value: scalarValue(row) } as WorkbenchGlobalPreference,
    });
  }
  for (const row of rows.projectPreferences) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      key: row.key,
      kind: "projectPreference" as const,
      projectId: row.project_id,
    };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "projectPreference",
      preference: { enabled: row.enabled === 1, key: row.key, value: scalarValue(row) } as WorkbenchProjectPreference,
      projectId: row.project_id,
    });
  }
  for (const row of rows.logicalProjectPreferences) {
    const parsedId = LogicalProjectIdSchema.safeParse(row.logical_project_id);
    if (!parsedId.success) {
      reportClientSchemaError("Rejected logical project preference identity", parsedId.error);
      continue;
    }
    const logicalProjectId = parsedId.data;
    const identity = {
      key: row.key,
      kind: "logicalProjectPreference" as const,
      logicalProjectId,
    };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      kind: "logicalProjectPreference",
      logicalProjectId,
      preference: row.key === "markTags"
        ? {
          enabled: row.enabled === 1, key: row.key,
          value: rows.logicalProjectMarkTags.filter(tag => tag.logical_project_id === row.logical_project_id)
            .sort(byPosition).map(({ color, name }) => ({ color, name })),
        }
        : { enabled: row.enabled === 1, key: row.key, value: scalarValue(row) } as WorkbenchLogicalProjectPreference,
    });
  }
  for (const row of rows.projectSidebarPreferences) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      key: row.key,
      kind: "sidebarPreference" as const,
      projectId: row.project_id,
    };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "sidebarPreference",
      preference: { key: row.key, value: scalarValue(row) } as WorkbenchSidebarPreference,
      projectId: row.project_id,
    });
  }
  for (const row of rows.projectSidebarFolders) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      folderId: row.folder_id,
      kind: "sidebarFolder" as const,
      projectId: row.project_id,
      scope: row.scope,
    };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, identity);
  }
  for (const row of rows.projectExpandedDirectories) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "expandedDirectory" as const,
      path: row.path,
      projectId: row.project_id,
    };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, identity);
  }
  for (const row of rows.lastLaunchTarget) {
    const identity = { kind: "lastLaunchTarget" as const };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "lastLaunchTarget",
      projectId: row.project_id,
    }, identity);
  }
  for (const row of rows.lastProjectSelections) {
    const identity = { kind: "lastProjectSelection" as const };
    if (row.deleted) {
      remove(row.revision, identity);
      continue;
    }
    const selectedProjectIds = row.mode === "unfiltered" ? null
      : [...rows.lastProjectSelectionProjects]
        .sort((left, right) => left.position - right.position)
        .flatMap(project => {
          const parsed = LogicalProjectIdSchema.safeParse(project.logical_project_id);
          if (parsed.success) return [parsed.data];
          reportClientSchemaError("Rejected last project selection identity", parsed.error);
          return [];
        });
    add(row.revision, 0, { kind: "lastProjectSelection", selectedProjectIds }, identity);
  }

  const fileDraftKey = (row: { daemon_registration_id: string; project_id: string; path: string }) =>
    `${row.daemon_registration_id}\0${row.project_id}\0${row.path}`;
  const fileDraftFrames = new Map<string, WorkbenchFileDraftHistoryFrame[]>();
  for (const row of [...rows.fileDraftHistoryFrames].sort((left, right) => left.position - right.position)) {
    const frames = fileDraftFrames.get(fileDraftKey(row)) ?? [];
    frames.push(row.kind === "snapshot"
      ? { kind: "snapshot", content: row.content!, timestamp: row.timestamp }
      : { kind: "patch", start: row.patch_start!, deletedText: row.deleted_text!, insertedText: row.inserted_text!,
        timestamp: row.timestamp });
    fileDraftFrames.set(fileDraftKey(row), frames);
  }
  const fileDraftHistories = new Map<string, WorkbenchFileDraftHistory>();
  for (const row of rows.fileDraftHistories) {
    const frames = fileDraftFrames.get(fileDraftKey(row)) ?? [];
    if (frames[0]?.kind === "snapshot" && row.current_index < frames.length) {
      fileDraftHistories.set(fileDraftKey(row), { currentIndex: row.current_index, frames });
    }
  }

  for (const row of rows.fileDrafts) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "fileDraft" as const,
      path: row.path,
      projectId: row.project_id,
    };
    const history = fileDraftHistories.get(fileDraftKey(row));
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      ...identity,
      value: {
        baselineContent: row.baseline_content!,
        content: row.content!,
        expectedMtimeMs: row.expected_mtime_ms,
        headContent: row.head_content,
        mode: row.mode!,
        ...(history ? { history } : {}),
      },
    });
  }

  const composerKey = (row: {
    daemon_registration_id: string;
    project_id: string;
    thread_id: string;
  }) => `${row.daemon_registration_id}\0${row.project_id}\0${row.thread_id}`;
  const composerReferences = new Map<string, PresentationDraftReference[]>();
  for (const row of [...rows.composerDraftReferences].sort((left, right) => left.position - right.position)) {
    const key = composerKey(row);
    const values = composerReferences.get(key) ?? [];
    values.push(row.kind === "feedback" ? {
      kind: "feedback",
      id: row.feedback_id!,
      daemonId: row.feedback_daemon_id!,
      category: row.feedback_category!,
      title: row.feedback_title!,
      author: row.feedback_author!,
      thread: row.feedback_thread!,
      createdAt: row.feedback_created_at!,
      report: row.body,
    } : {
      kind: "updateIssue",
      text: row.body,
    });
    composerReferences.set(key, values);
  }
  const composerAttachments = new Map<string, WorkbenchThreadComposerAttachmentDraft[]>();
  for (const row of [...rows.composerDraftAttachments].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))) {
    const key = composerKey(row);
    const values = composerAttachments.get(key) ?? [];
    values.push(...draftAttachment(row.id, row));
    composerAttachments.set(key, values);
  }
  for (const row of rows.composerDrafts) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "composerDraft" as const,
      projectId: row.project_id,
      threadId: row.thread_id,
    };
    if (row.deleted) remove(row.revision, identity);
    else add(row.revision, 0, {
      ...identity,
      value: {
        attachments: composerAttachments.get(composerKey(row)) ?? [],
        references: composerReferences.get(composerKey(row)) ?? [],
        text: row.text!,
        updatedAt: row.updated_at!,
      },
    });
  }

  const questionnaireAnswers = new Map<string, Record<string, string>>();
  const questionnaireSelections = new Map<string, Record<string, string[]>>();
  const questionnaireAttachments = new Map<string, WorkbenchThreadComposerAttachmentDraft[]>();
  const questionnaireKey = (row: {
    daemon_registration_id: string;
    project_id: string;
    request_key: string;
    thread_id: string;
  }) => `${row.daemon_registration_id}\0${row.project_id}\0${row.thread_id}\0${row.request_key}`;
  for (const row of rows.questionnaireDraftAnswers) {
    const key = questionnaireKey(row);
    const values = questionnaireAnswers.get(key) ?? {};
    values[row.key] = row.answer;
    questionnaireAnswers.set(key, values);
  }
  for (const row of rows.questionnaireDraftSelections) {
    const key = questionnaireKey(row);
    const values = questionnaireSelections.get(key) ?? {};
    (values[row.key] ??= []).push(row.value);
    questionnaireSelections.set(key, values);
  }
  for (const row of [...rows.questionnaireDraftAttachments].sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))) {
    const key = questionnaireKey(row);
    const values = questionnaireAttachments.get(key) ?? [];
    values.push(...draftAttachment(row.key, row));
    questionnaireAttachments.set(key, values);
  }
  const groupBy = <Row extends { position: number }>(items: readonly Row[], keyOf: (row: Row) => string) => {
    const groups = new Map<string, Row[]>();
    for (const row of [...items].sort((a, b) => a.position - b.position)) {
      const key = keyOf(row);
      groups.set(key, [...groups.get(key) ?? [], row]);
    }
    return groups;
  };
  const questionnaireOptions = groupBy(rows.questionnaireDraftQuestionOptions, row => `${questionnaireKey(row)}\0${row.question_position}`);
  const questionnaireQuestions = groupBy(rows.questionnaireDraftQuestions, questionnaireKey);
  const questionnaireSources = new Map(rows.questionnaireDraftSources.map(row => [questionnaireKey(row), {
    askedAfterItemId: row.asked_after_item_id,
    questions: (questionnaireQuestions.get(questionnaireKey(row)) ?? []).map(question => ({
      id: question.question_id, header: question.header, question: question.question,
      options: (questionnaireOptions.get(`${questionnaireKey(row)}\0${question.position}`) ?? [])
        .map(option => ({ label: option.label, description: option.description })),
    })),
  }]));
  for (const row of rows.questionnaireDrafts) {
    const identity = {
      daemonRegistrationId: row.daemon_registration_id,
      kind: "questionnaireDraft" as const,
      projectId: row.project_id,
      requestKey: row.request_key,
      threadId: row.thread_id,
    };
    if (row.deleted) remove(row.revision, identity);
    else {
      const key = questionnaireKey(row);
      add(row.revision, 0, {
        ...identity,
        value: {
          attachments: questionnaireAttachments.get(key) ?? [],
          customValues: questionnaireAnswers.get(key) ?? {},
          selectedValues: questionnaireSelections.get(key) ?? {},
          source: questionnaireSources.get(key) ?? null,
          updatedAt: row.updated_at!,
        },
      });
    }
  }

  return changes.sort((left, right) => left.revision - right.revision);
}
