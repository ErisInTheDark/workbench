/*
 * Exports:
 * - projectDaemonRequests: daemon requests for the project catalogue, trees, files, stores, discovery, inaccessible-project merges,
 *   creation, search, native file actions, and the agent, skill and proof-of-work checklist catalogues.
 * - WorkbenchFileWriteResult: successful save or optimistic-write conflict.
 * - WorkbenchProjectFileFingerprintSchema/WorkbenchProjectFileLocateResultSchema (+types): find a dropped file already in a project.
 * - PROJECT_FILE_FINGERPRINT_SLICE_BYTES: bytes hashed from each end of a fingerprinted file.
 * - WorkbenchAgentDefinitionResponse/WorkbenchSkillCatalogResponse/WorkbenchInstructionPack: agent and skill catalogue results.
 */
import { z } from "workbench-shared/schema";
import type {
  DeleteFileResponse,
  FilePayload,
  OpenFileInEditorRequest,
  OpenFileInEditorResponse,
  ResolveExternalFileLinkRootsRequest,
  ResolveExternalFileLinkRootsResponse,
  RevealProjectEntryRequest,
  RevealProjectEntryResponse,
  SaveConflictPayload,
  SaveFilePayload,
  WorkbenchAgentDefinition,
  WorkbenchAgentOption,
  WorkbenchProjectsPayload,
  WorkbenchSkillSummary,
} from "../../../types.ts";
import { FilePayloadSchema } from "../../project/project-file.ts";
import { ProofOfWorkChecklistSchema, type ProofOfWorkChecklist } from "../../thread/proof-of-work.ts";
import { WorkflowModeSchema, type WorkflowMode } from "../../thread/workflow-modes.ts";
import {
  ProjectCreateResultSchema, ProjectFolderListSchema,
  type ProjectCreateRequest, type ProjectCreateResult, type ProjectFolderList, type ProjectFolderListRequest,
} from "../../project/project-creation.ts";
import {
  ProjectDiscoverySettingsReadSchema, ProjectDiscoverySettingsResultSchema,
  type ProjectDiscoverySettingsResult, type ProjectDiscoverySettingsUpdate,
} from "../../project/project-discovery-settings.ts";
import {
  InaccessibleProjectsSchema, ProjectMergeResultSchema,
  type InaccessibleProjects, type ProjectMergeRequest, type ProjectMergeResult,
} from "../../project/project-merge.ts";
import {
  WorkbenchProjectFileIndexResponseSchema,
  type WorkbenchProjectFileIndexRequest, type WorkbenchProjectFileIndexResponse,
} from "../../project/project-file-index.ts";
import { WorkbenchProjectLocationsPayloadSchema, type WorkbenchProjectLocationsPayload } from "../../project/project-location.ts";
import {
  WorkbenchDeleteFileResultSchema, WorkbenchProjectsPayloadSchema,
} from "../../project/project-state.ts";
import {
  ProjectStoreSnapshotSchema, ProjectStoreUpdateResultSchema,
  type ProjectStoreReadRequest, type ProjectStoreSnapshot, type ProjectStoreUpdateRequest, type ProjectStoreUpdateResult,
} from "../../project/project-store.ts";
import { WorkbenchSearchResponseSchema, type WorkbenchSearchRequest, type WorkbenchSearchResponse } from "../../search/workbench-search.ts";
import { defineDaemonRequest } from "../define-daemon-request.ts";

export interface WorkbenchInstructionPack {
  content: string;
  name: string;
  path: string;
}

export interface WorkbenchAgentDefinitionResponse {
  providerGlobalDuplicate: boolean;
  data: WorkbenchAgentDefinition;
}

export interface WorkbenchSkillCatalogResponse {
  data: WorkbenchSkillSummary[];
  instructionPacks: WorkbenchInstructionPack[];
  instructions: string;
}

export type WorkbenchFileWriteResult = SaveFilePayload | SaveConflictPayload;

/** Bytes hashed from each end of a file for its fingerprint; a file shorter than this hashes whole at both ends. */
export const PROJECT_FILE_FINGERPRINT_SLICE_BYTES = 64 * 1024;
/** What a browser knows of a dropped file: its name, size, modified time and SHA-256 of its first and last slice. */
export const WorkbenchProjectFileFingerprintSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1).max(1024),
  bytes: z.number().int().nonnegative(),
  modifiedAtMs: z.number().int().nonnegative(),
  headSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  tailSha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
export type WorkbenchProjectFileFingerprint = z.infer<typeof WorkbenchProjectFileFingerprintSchema>;
/** The one project file matching the fingerprint, absolute on the daemon; null when none or several do. */
export const WorkbenchProjectFileLocateResultSchema = z.object({ path: z.string().min(1).nullable() }).strict();
export type WorkbenchProjectFileLocateResult = z.infer<typeof WorkbenchProjectFileLocateResultSchema>;

const recordSchema = z.object({}).passthrough();
const fileWriteSchema = z.union([
  z.object({ actualMtimeMs: z.number(), error: z.string(), expectedMtimeMs: z.number(), path: z.string() }).passthrough(),
  z.object({ changes: z.record(z.string(), recordSchema), mtimeMs: z.number(), path: z.string(), projectId: z.string(), updatedAt: z.string() }).passthrough(),
]);

export const projectDaemonRequests = {
  "project/catalog/read": defineDaemonRequest<object, WorkbenchProjectsPayload>()({ route: "installation", result: WorkbenchProjectsPayloadSchema }),
  "project/locations/read": defineDaemonRequest<object, WorkbenchProjectLocationsPayload>()({
    // App-owned projection read.
    route: "app", result: WorkbenchProjectLocationsPayloadSchema,
  }),
  "project/tree/refresh": defineDaemonRequest<{ projectId: string }, { accepted: true }>()({
    route: "folder", result: z.object({ accepted: z.literal(true) }),
  }),
  "project/file/delete": defineDaemonRequest<{ projectId: string; path: string; confirmUntracked?: boolean }, DeleteFileResponse>()({
    route: "folder", result: WorkbenchDeleteFileResultSchema,
  }),
  "project/file-index/read": defineDaemonRequest<WorkbenchProjectFileIndexRequest, WorkbenchProjectFileIndexResponse>()({
    route: "folder", result: WorkbenchProjectFileIndexResponseSchema,
  }),
  "project/file/read": defineDaemonRequest<{ path: string; projectId: string }, FilePayload>()({ route: "folder", result: FilePayloadSchema }),
  "project/file/locate": defineDaemonRequest<WorkbenchProjectFileFingerprint, WorkbenchProjectFileLocateResult>()({
    route: "folder", result: WorkbenchProjectFileLocateResultSchema,
  }),
  "project/file/reset": defineDaemonRequest<
    { expectedMtimeMs: number; force?: boolean; path: string; projectId: string }, WorkbenchFileWriteResult
  >()({ route: "folder", result: fileWriteSchema }),
  "project/file/save": defineDaemonRequest<
    { content: string; expectedMtimeMs: number; force?: boolean; path: string; projectId: string }, WorkbenchFileWriteResult
  >()({ route: "folder", result: fileWriteSchema }),
  "project/store/read": defineDaemonRequest<ProjectStoreReadRequest, ProjectStoreSnapshot>()({ route: "folder", result: ProjectStoreSnapshotSchema }),
  "project/store/update": defineDaemonRequest<ProjectStoreUpdateRequest, ProjectStoreUpdateResult>()({
    route: "folder", result: ProjectStoreUpdateResultSchema,
  }),
  "project/discovery-settings/read": defineDaemonRequest<object, ProjectDiscoverySettingsUpdate>()({
    route: "installation", result: ProjectDiscoverySettingsReadSchema,
  }),
  "project/discovery-settings/update": defineDaemonRequest<ProjectDiscoverySettingsUpdate, ProjectDiscoverySettingsResult>()({
    route: "installation", result: ProjectDiscoverySettingsResultSchema,
  }),
  "project/inaccessible/read": defineDaemonRequest<object, InaccessibleProjects>()({
    route: "installation", result: InaccessibleProjectsSchema,
  }),
  "project/merge": defineDaemonRequest<ProjectMergeRequest, ProjectMergeResult>()({
    route: "installation", result: ProjectMergeResultSchema,
  }),
  "project/folders/list": defineDaemonRequest<ProjectFolderListRequest, ProjectFolderList>()({ route: "installation", result: ProjectFolderListSchema }),
  "project/create": defineDaemonRequest<ProjectCreateRequest, ProjectCreateResult>()({ route: "installation", result: ProjectCreateResultSchema }),
  "search/query": defineDaemonRequest<WorkbenchSearchRequest, WorkbenchSearchResponse>()({ route: "folder", result: WorkbenchSearchResponseSchema }),
  "native/file/open": defineDaemonRequest<OpenFileInEditorRequest, OpenFileInEditorResponse>()({
    route: "folder", result: z.object({ ok: z.literal(true), path: z.string(), projectId: z.string().nullable() }).passthrough(),
  }),
  "native/file/reveal": defineDaemonRequest<RevealProjectEntryRequest, RevealProjectEntryResponse>()({
    route: "folder", result: z.object({ ok: z.literal(true), path: z.string(), projectId: z.string().nullable() }).passthrough(),
  }),
  "native/file/link-roots": defineDaemonRequest<ResolveExternalFileLinkRootsRequest, ResolveExternalFileLinkRootsResponse>()({
    route: "folder", result: z.object({ roots: z.array(recordSchema) }).strict(),
  }),
  "agents/list": defineDaemonRequest<{ projectId: string }, { data: WorkbenchAgentOption[] }>()({
    route: "folder", result: z.object({ data: z.array(recordSchema) }).strict(),
  }),
  "agents/read": defineDaemonRequest<{ agentPath: string; projectId: string; provider: string }, WorkbenchAgentDefinitionResponse>()({
    route: "folder", result: z.object({ providerGlobalDuplicate: z.boolean(), data: recordSchema }).strict(),
  }),
  "skills/read": defineDaemonRequest<{ projectId: string | null; provider: string }, WorkbenchSkillCatalogResponse>()({
    route: "folder", result: z.object({ data: z.array(recordSchema), instructionPacks: z.array(recordSchema), instructions: z.string() }).strict(),
  }),
  "proof-of-work/read": defineDaemonRequest<{ projectId: string | null }, { data: ProofOfWorkChecklist[] }>()({
    route: "folder", result: z.object({ data: z.array(ProofOfWorkChecklistSchema) }).strict(),
  }),
  "workflow-modes/read": defineDaemonRequest<{ projectId: string | null }, { data: WorkflowMode[] }>()({
    route: "folder", result: z.object({ data: z.array(WorkflowModeSchema) }).strict(),
  }),
};
