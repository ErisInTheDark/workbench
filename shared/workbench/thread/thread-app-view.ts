/*
 * Exports:
 * - APP_VIEW_DRAFT_TEXT_MAX: longest draft text an app view carries; longer drafts arrive cut, marked truncated.
 * - AppViewAttachmentSchema/AppViewAttachment: one draft attachment as an agent sees it; its content is fetched separately.
 * - AppViewComposerDraftSchema/AppViewComposerDraft: one browser's unsent message for a thread.
 * - AppViewAnswerDraftSchema/AppViewAnswerDraft: one browser's half-filled answers to a thread's questionnaire.
 * - AppThreadViewSchema/AppThreadView: what the same-device app shows for one thread: sidebar priority, snooze, folder and drafts.
 * - AppNewThreadDraftSchema/AppNewThreadDraft: an unsent new-thread draft targeting the asking daemon.
 * - AppViewRequestSchema/AppViewRequest, AppViewSchema/AppView: one app view read of the asking daemon's threads, and its answer.
 * - AppAttachmentRequestSchema/AppAttachmentRequest, AppAttachmentResultSchema: copy one draft attachment into the asking thread's files.
 */
import { z } from "workbench-shared/schema";
import { PresentationDraftReferenceSchema } from "../../state/workbench-presentation-state.ts";
import { WorkbenchThreadIdSchema } from "../identity.ts";
import { ThreadSnoozeSchema } from "./thread-snooze.ts";

export const APP_VIEW_DRAFT_TEXT_MAX = 50_000;

const id = z.string().min(1).max(256);
const time = z.number().int().nonnegative();
const text = z.string().max(APP_VIEW_DRAFT_TEXT_MAX);

export const AppViewAttachmentSchema = z.object({
  id,
  kind: z.enum(["image", "file", "projectFile"]),
  /** Images have none. */
  name: z.string().max(1024).nullable(),
  mediaType: z.string().max(256).nullable(),
  bytes: time.nullable(),
  /** A project file's path inside the draft's project. */
  path: z.string().max(4096).nullable(),
}).strict();
export type AppViewAttachment = z.infer<typeof AppViewAttachmentSchema>;

export const AppViewComposerDraftSchema = z.object({
  text, truncated: z.boolean(),
  references: z.array(PresentationDraftReferenceSchema).max(200),
  attachments: z.array(AppViewAttachmentSchema).max(200),
  updatedAt: time,
}).strict();
export type AppViewComposerDraft = z.infer<typeof AppViewComposerDraftSchema>;

export const AppViewAnswerDraftSchema = z.object({
  requestKey: id,
  /** Option labels picked per question id. */
  selected: z.record(z.string(), z.array(z.string().max(1024)).max(64)),
  /** Typed answers per question id. */
  custom: z.record(z.string(), text),
  /** The questions as asked, kept so the app can show answers its daemon forgot; null when the app never kept them. */
  questions: z.array(z.object({ id, question: z.string().max(4096) }).strict()).max(64).nullable(),
  attachments: z.array(AppViewAttachmentSchema).max(200),
  updatedAt: time,
}).strict();
export type AppViewAnswerDraft = z.infer<typeof AppViewAnswerDraftSchema>;

export const AppThreadViewSchema = z.object({
  threadId: WorkbenchThreadIdSchema,
  priority: z.enum(["pinned", "main", "snoozed"]),
  snooze: ThreadSnoozeSchema.nullable(),
  folder: z.string().max(512).nullable(),
  /** One per browser holding a draft, newest first. */
  drafts: z.array(AppViewComposerDraftSchema).max(32),
  answers: z.array(AppViewAnswerDraftSchema).max(64),
}).strict();
export type AppThreadView = z.infer<typeof AppThreadViewSchema>;

export const AppNewThreadDraftSchema = z.object({
  draftId: id,
  projectId: id,
  prompt: text, truncated: z.boolean(),
  references: z.array(PresentationDraftReferenceSchema).max(200),
  attachments: z.array(AppViewAttachmentSchema).max(200),
  /** Who would run it, as `profile <id> (<harness> <model>)` or `<harness> <model> [effort]`. */
  runner: z.string().max(1024),
  priority: z.enum(["pinned", "main", "snoozed"]),
  folder: z.string().max(512).nullable(),
  updatedAt: time,
}).strict();
export type AppNewThreadDraft = z.infer<typeof AppNewThreadDraftSchema>;

export const AppViewRequestSchema = z.object({
  threadIds: z.array(WorkbenchThreadIdSchema).max(2_000),
  newThreadDrafts: z.boolean(),
}).strict();
export type AppViewRequest = z.infer<typeof AppViewRequestSchema>;

/** Threads the app shows nothing special for are left out: main priority, no snooze, folder or drafts. */
export const AppViewSchema = z.object({
  threads: z.array(AppThreadViewSchema).max(2_000),
  newThreadDrafts: z.array(AppNewThreadDraftSchema).max(500),
}).strict();
export type AppView = z.infer<typeof AppViewSchema>;

/** `threadId` names the thread or new-thread draft holding the attachment; the copy lands in `callerThreadId`'s files. */
export const AppAttachmentRequestSchema = z.object({ threadId: id, attachmentId: id, callerThreadId: WorkbenchThreadIdSchema }).strict();
export type AppAttachmentRequest = z.infer<typeof AppAttachmentRequestSchema>;
export const AppAttachmentResultSchema = z.object({ name: z.string().min(1), path: z.string().min(1) }).strict();
