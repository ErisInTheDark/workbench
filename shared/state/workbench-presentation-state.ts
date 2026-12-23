/*
 * Exports:
 * - PresentationDraftReferenceSchema/PresentationDraftReference: a composer reference a new-thread draft keeps.
 * - PresentationDraftInputSchema/PresentationDraftInput: app-owned unsent content and one concrete target.
 * - PresentationDraftAttachmentSchema/PresentationDraftAttachment: a saved draft image, stored file or project file pointer.
 * - PresentationMutationSchema/PresentationMutation: revision-checked presentation intents, incl. renaming drafts, hiding project folders, thread snoozes and pins,
 *   home folder edits and grouping promoted threads with their parent once.
 * - PresentationSnapshotSchema/PresentationSnapshot: app drafts (with any rename), layout, hidden folders, thread snoozes and pins, home folders, and compact
 *   accepted-launch history.
 * - WorkbenchPresentationRevisionEventSchema: compact app presentation change notice.
 * - WorkbenchPresentationImportStatusSchema/WorkbenchPresentationImportStatus: bounded server import progress.
 * - presentationDraftAttachmentUrl/isPresentationDraftAttachmentUrl: where a saved draft image or file's content is served.
 */
import { z } from "workbench-shared/schema";
import { DaemonIdSchema, FolderIdSchema, LogicalProjectIdSchema, ThreadDisplayKeySchema, WorkbenchThreadIdSchema } from "../workbench/identity.ts";
import { HOME_FOLDER_PRIORITIES, HomeFolderEditSchema } from "../workbench/thread/home-folders.ts";
import { ThreadSnoozeSchema } from "../workbench/thread/thread-snooze.ts";
import { ProjectLocationReferenceSchema, WorkbenchProjectLocationsPayloadSchema } from "../workbench/project/project-location.ts";
import { WorkbenchComposerProfileSelectionSchema } from "../workbench/thread/thread-state.ts";
import { ComposerReferenceSchema } from "../workbench/thread/composer-reference.ts";
import { WorkbenchThreadAddressedFeedbackSchema } from "../workbench/thread/thread-addressed-feedback.ts";

const revision = z.number().int().nonnegative();
const attachmentId = z.string().min(1);
/** No `kind` is an image; images and files have stored content, a project file is a pointer into the draft's project. */
export const PresentationDraftAttachmentSchema = z.union([
  z.object({ id: attachmentId, kind: z.literal("file"), mediaType: z.string().min(1), contentHash: z.string().min(1),
    name: z.string().min(1), bytes: revision }).strict(),
  z.object({ id: attachmentId, kind: z.literal("projectFile"), name: z.string().min(1), path: z.string().min(1),
    bytes: revision }).strict(),
  z.object({ id: attachmentId, kind: z.literal("image").optional(), mediaType: z.string().min(1),
    contentHash: z.string().min(1) }).strict(),
]);
export type PresentationDraftAttachment = z.infer<typeof PresentationDraftAttachmentSchema>;

const DRAFT_ATTACHMENT_URL = /^\/api\/workbench-presentation\/drafts\/[^/?#]+\/attachments\/[^/?#]+$/u;

export function presentationDraftAttachmentUrl(draftId: string, attachmentId: string) {
  return `/api/workbench-presentation/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export function isPresentationDraftAttachmentUrl(url: string) {
  return DRAFT_ATTACHMENT_URL.test(url);
}
export const WorkbenchPresentationRevisionEventSchema = z.object({ revision }).strict();
export const WorkbenchPresentationImportStatusSchema = z.object({
  phase: z.enum(["idle", "running", "complete", "partial", "failed"]),
  scanned: z.number().int().nonnegative(),
  imported: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
}).strict();
export type WorkbenchPresentationImportStatus = z.infer<typeof WorkbenchPresentationImportStatusSchema>;
const uuid = z.uuid();
const layoutScope = z.enum(["project", "home", "pinned"]);
const member = z.object({
  id: uuid,
  scope: layoutScope,
  logicalProjectId: LogicalProjectIdSchema.nullable(),
  kind: z.enum(["draft", "thread"]),
  draftId: uuid.nullable(),
  thread: z.object({
    location: ProjectLocationReferenceSchema,
    threadId: z.string().min(1),
  }).strict().nullable(),
  position: revision,
  /**
   * The section this position orders, so a thread keeps its spot in a section it left; null orders every section, as
   * layouts saved before sections were stored do.
   */
  section: z.enum(["pinned", "snoozed", "settled"]).nullable().optional(),
}).strict();
const layoutInput = z.object({
  scope: layoutScope,
  logicalProjectId: LogicalProjectIdSchema.nullable(),
  members: z.array(member),
}).strict();
/** Feedback reports and failed update issues a new-thread draft hands its agent; todos only exist on threads. */
export const PresentationDraftReferenceSchema = z.discriminatedUnion("kind", [
  WorkbenchThreadAddressedFeedbackSchema,
  ComposerReferenceSchema.options[2],
]);
export type PresentationDraftReference = z.infer<typeof PresentationDraftReferenceSchema>;
export const PresentationDraftInputSchema = z.object({
  id: uuid,
  logicalProjectId: LogicalProjectIdSchema,
  target: ProjectLocationReferenceSchema,
  prompt: z.string(),
  /** Absent from browsers that predate references; the stored references are then left as they are. */
  references: z.array(PresentationDraftReferenceSchema).max(200).optional(),
  selection: WorkbenchComposerProfileSelectionSchema,
  updatedAt: revision,
}).strict();
export type PresentationDraftInput = z.infer<typeof PresentationDraftInputSchema>;
const draft = PresentationDraftInputSchema.extend({
  revision,
  phase: z.enum(["importing", "unsent", "submitting", "accepted", "deleted"]),
  pinned: z.boolean().default(false),
  snoozed: z.boolean().default(false),
  /** The user's rename; null drafts are named by their prompt. */
  title: z.string().min(1).nullable().optional(),
  launchId: uuid.nullable(),
  acceptedThreadId: z.string().nullable(),
  attachments: z.array(PresentationDraftAttachmentSchema),
});
export const PresentationSnapshotSchema = z.object({
  revision,
  daemons: z.array(z.object({ id: DaemonIdSchema, hostname: z.string() }).strict()),
  projects: z.array(z.object({ id: LogicalProjectIdSchema, matchKey: z.string(), label: z.string() }).strict()),
  locations: z.array(z.object({
    target: ProjectLocationReferenceSchema, logicalProjectId: LogicalProjectIdSchema,
    identityKey: z.string(), name: z.string(), rootPath: z.string(),
  }).strict()),
  defaults: z.array(z.object({
    target: ProjectLocationReferenceSchema,
    selection: WorkbenchComposerProfileSelectionSchema,
    revision,
  }).strict()),
  recentLaunches: z.array(z.object({
    logicalProjectId: LogicalProjectIdSchema,
    target: ProjectLocationReferenceSchema,
    revision,
  }).strict()).optional(),
  drafts: z.array(draft),
  members: z.array(member),
  divergences: z.array(z.object({
    daemonId: DaemonIdSchema, sourceKind: z.enum(["draft", "layout"]),
    sourceId: z.string(), importedRevision: revision, latestRevision: revision,
  }).strict()),
  sourceMappings: z.array(z.object({
    daemonId: DaemonIdSchema, sourceKind: z.enum(["draft", "folder", "member"]),
    sourceId: z.string().min(1), targetId: uuid, sourceRevision: revision.nullable(),
  }).strict()),
  /** Folders this app hides from a logical project's sidebar, threads, counts and folder picker. */
  hiddenLocations: z.array(z.object({
    logicalProjectId: LogicalProjectIdSchema, target: ProjectLocationReferenceSchema,
  }).strict()).optional(),
  /** App-owned thread snoozes; daemons never decide snooze placement. */
  threadSnoozes: z.array(ThreadSnoozeSchema).optional(),
  /** App-owned thread pins; daemons never store them, and their agents read them only through the app view. */
  threadPins: z.array(WorkbenchThreadIdSchema).optional(),
  /** Cross-project folders by local display key (`thread:<uuid>`, `draft:<id>`), members in folder order. */
  homeFolders: z.array(z.object({
    folderId: FolderIdSchema, title: z.string().min(1), keys: z.array(ThreadDisplayKeySchema).min(1),
    priority: z.enum(HOME_FOLDER_PRIORITIES).optional(),
    beforeKey: z.string().min(1).nullable().optional(),
    launchProjectId: LogicalProjectIdSchema.optional(),
  }).strict()).optional(),
}).strict();
export type PresentationSnapshot = z.infer<typeof PresentationSnapshotSchema>;
export const PresentationMutationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("registerLocations"), daemonId: DaemonIdSchema, hostname: z.string(),
    catalog: WorkbenchProjectLocationsPayloadSchema,
  }).strict(),
  z.object({
    kind: z.literal("putDraft"), expectedRevision: revision.nullable(), draft: PresentationDraftInputSchema,
    /** A new task started in a home folder joins it. */
    placement: z.object({ homeFolderId: FolderIdSchema }).strict().optional(),
  }).strict(),
  z.object({
    kind: z.literal("deleteDraft"), draftId: uuid, expectedRevision: revision,
  }).strict(),
  z.object({
    kind: z.literal("setDraftPriority"), draftId: uuid, expectedRevision: revision,
    pinned: z.boolean(), snoozed: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("setDraftTitle"), draftId: uuid, expectedRevision: revision, title: z.string().max(1000),
  }).strict(),
  z.object({
    kind: z.literal("setLocationsHidden"), logicalProjectId: LogicalProjectIdSchema,
    targets: z.array(ProjectLocationReferenceSchema).min(1).max(200), hidden: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("deleteAttachment"), draftId: uuid,
    attachmentId: z.string().min(1), expectedRevision: revision,
  }).strict(),
  /** A project file has no content to upload, so it joins its draft by mutation. */
  z.object({
    kind: z.literal("putProjectFileAttachment"), draftId: uuid, expectedRevision: revision,
    attachment: PresentationDraftAttachmentSchema.options[1].omit({ kind: true }),
  }).strict(),
  z.object({
    kind: z.literal("reserveLaunch"), draftId: uuid, expectedRevision: revision, launchId: uuid,
    selection: WorkbenchComposerProfileSelectionSchema,
  }).strict(),
  z.object({
    kind: z.literal("completeLaunch"), draftId: uuid, launchId: uuid, threadId: z.string().min(1),
  }).strict(),
  /**
   * End a reservation no launch will finish: the draft becomes editable again, or with `discard` is deleted because
   * its content already lives on (a launched thread or an identical draft).
   */
  z.object({ kind: z.literal("releaseLaunch"), draftId: uuid, launchId: uuid, discard: z.literal(true).optional() }).strict(),
  /** Replace these threads' snoozes whole, and wake (delete) the listed ones. */
  z.object({
    kind: z.literal("setThreadSnoozes"),
    put: z.array(ThreadSnoozeSchema).max(500), wake: z.array(WorkbenchThreadIdSchema).max(500),
  }).strict(),
  z.object({
    kind: z.literal("setThreadPins"),
    pin: z.array(WorkbenchThreadIdSchema).max(500), unpin: z.array(WorkbenchThreadIdSchema).max(500),
  }).strict(),
  /** Keys are local display keys; a position names a home folder `folder:<id>`. */
  z.object({ kind: z.literal("editHomeFolders"), expectedRevision: revision, edit: HomeFolderEditSchema }).strict(),
  /**
   * Put each promoted thread into its parent's folder once, when the parent has one; otherwise it stays top level. One
   * seen before is left where the user put it.
   */
  z.object({
    kind: z.literal("groupPromotedThreads"),
    promotions: z.array(z.object({ threadId: WorkbenchThreadIdSchema, parentThreadId: WorkbenchThreadIdSchema }).strict()).min(1).max(200),
  }).strict(),
  layoutInput.extend({ kind: z.literal("saveLayout"), expectedRevision: revision }).strict(),
  /** `leaveHomeFolder`: the local key of a thread or draft the same write takes out of its home folder. */
  z.object({
    kind: z.literal("saveLayouts"), expectedRevision: revision,
    layouts: z.array(layoutInput).min(1).max(2),
    leaveHomeFolder: z.string().min(1).optional(),
  }).strict(),
  z.object({
    kind: z.literal("importDraft"), daemonId: DaemonIdSchema, sourceId: z.string().min(1),
    sourceRevision: revision, draft: PresentationDraftInputSchema,
    pinned: z.boolean().default(false), snoozed: z.boolean().default(false),
    attachments: z.array(z.object({
      id: z.string().min(1), mediaType: z.string().min(1), contentHash: z.string().min(1),
    }).strict()),
  }).strict(),
  z.object({
    kind: z.literal("finishImportDraft"), daemonId: DaemonIdSchema, sourceId: z.string().min(1),
    draftId: uuid, sourceRevision: revision,
  }).strict(),
]);
export type PresentationMutation = z.infer<typeof PresentationMutationSchema>;
