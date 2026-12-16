/*
 * Exports:
 * - AgentAppViewPorts: the presentation state, browser stores and file delivery the view reads and copies through.
 * - default WorkbenchAgentAppView: answer an agent's daemon with what this app shows for that daemon's threads (sidebar priority,
 *   snooze, folder, composer drafts and half-filled questionnaire answers) and its unsent new-thread drafts, and copy one draft
 *   attachment into an agent thread's files.
 */
import type { PresentationDraftAttachment, PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchClientStateAttachmentIdentity } from "workbench-shared/state/workbench-client-state";
import type { WorkbenchThreadComposerAttachmentDraft } from "workbench-shared/types";
import type { DaemonId } from "workbench-shared/workbench/identity";
import {
  APP_VIEW_DRAFT_TEXT_MAX, type AppAttachmentRequest, type AppNewThreadDraft, type AppThreadView, type AppView,
  type AppViewAttachment, type AppViewRequest,
} from "workbench-shared/workbench/thread/thread-app-view";
import type WorkbenchBrowserStateRegistry from "../state/WorkbenchBrowserStateRegistry";
import type { StoredThreadDraft } from "../state/WorkbenchBrowserStateRegistry";
import type WorkbenchPresentationController from "../state/WorkbenchPresentationController";

export interface AgentAppViewPorts {
  presentation: Pick<WorkbenchPresentationController, "read" | "readAttachment">;
  state: Pick<WorkbenchBrowserStateRegistry, "readThreadDrafts" | "readBrowserAttachment">;
  deliver(daemonId: DaemonId, upload: { threadId: string; uploadId: string; name: string; chunks: Iterable<Uint8Array> }):
    Promise<{ name: string; path: string }>;
}

const UNSENT_PHASES: ReadonlySet<string> = new Set(["importing", "unsent"]);
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

function cut(text: string) {
  return { text: text.slice(0, APP_VIEW_DRAFT_TEXT_MAX), truncated: text.length > APP_VIEW_DRAFT_TEXT_MAX };
}

function fromComposer(item: WorkbenchThreadComposerAttachmentDraft): AppViewAttachment {
  if (item.kind === "file") return { id: item.id, kind: "file", name: item.name, mediaType: item.mediaType, bytes: item.bytes, path: null };
  if (item.kind === "projectFile") return { id: item.id, kind: "projectFile", name: item.name, mediaType: null, bytes: item.bytes, path: item.path };
  return { id: item.id, kind: "image", name: null, mediaType: null, bytes: null, path: null };
}

function fromPresentation(item: PresentationDraftAttachment): AppViewAttachment {
  if (item.kind === "file") return { id: item.id, kind: "file", name: item.name, mediaType: item.mediaType, bytes: item.bytes, path: null };
  if (item.kind === "projectFile") return { id: item.id, kind: "projectFile", name: item.name, mediaType: null, bytes: item.bytes, path: item.path };
  return { id: item.id, kind: "image", name: null, mediaType: item.mediaType, bytes: null, path: null };
}

/** Images carry no name of their own. */
function fileName(attachmentId: string, name: string | null, mediaType: string) {
  return name ?? `image-${attachmentId.replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 12) || "draft"}.${IMAGE_EXTENSIONS[mediaType] ?? "bin"}`;
}

function runner(selection: PresentationSnapshot["drafts"][number]["selection"]) {
  const { harness, model, reasoningEffort } = selection.settings;
  const settings = [harness, model, reasoningEffort].filter(Boolean).join(" ");
  return selection.kind === "profile" ? `profile ${selection.profileId} (${settings})` : settings;
}

function folders(snapshot: PresentationSnapshot) {
  const titles = new Map(snapshot.folders.map(folder => [folder.id, folder.title]));
  const byMember = (member: PresentationSnapshot["members"][number]) => member.folderId ? titles.get(member.folderId) ?? null : null;
  return {
    thread: new Map(snapshot.members.flatMap(member => member.thread ? [[member.thread.threadId, byMember(member)] as const] : [])),
    draft: new Map(snapshot.members.flatMap(member => member.draftId ? [[member.draftId, byMember(member)] as const] : [])),
  };
}

function attachmentIdentity({ record }: StoredThreadDraft): WorkbenchClientStateAttachmentIdentity {
  const owner = { daemonRegistrationId: record.daemonRegistrationId, projectId: record.projectId, threadId: record.threadId };
  return record.kind === "composerDraft" ? { kind: "composerDraft", ...owner } : { kind: "questionnaireDraft", ...owner, requestKey: record.requestKey };
}

export default class WorkbenchAgentAppView {
  constructor(private readonly ports: AgentAppViewPorts) {}

  /** Only `daemonId`'s own threads and new-thread drafts; the daemon names the threads it asks about. */
  async read(daemonId: DaemonId, request: AppViewRequest): Promise<AppView> {
    const snapshot = this.ports.presentation.read();
    const ids = new Set<string>(request.threadIds);
    const stored = ids.size ? await this.ports.state.readThreadDrafts(daemonId, ids) : [];
    const inFolder = folders(snapshot);
    const snoozes = new Map((snapshot.threadSnoozes ?? []).map(snooze => [snooze.threadId as string, snooze]));
    const pins = new Set<string>(snapshot.threadPins ?? []);
    const threads = request.threadIds.flatMap((threadId): AppThreadView[] => {
      const mine = stored.filter(({ record }) => record.threadId === threadId);
      const drafts = mine.flatMap(({ record }) => record.kind === "composerDraft" && (record.value.text.trim() || record.value.attachments.length) ? [{
        ...cut(record.value.text), references: record.value.references ?? [], attachments: record.value.attachments.map(fromComposer),
        updatedAt: record.value.updatedAt,
      }] : []).sort((left, right) => right.updatedAt - left.updatedAt);
      const answers = mine.flatMap(({ record }) => record.kind === "questionnaireDraft" ? [{
        requestKey: record.requestKey, selected: record.value.selectedValues,
        custom: Object.fromEntries(Object.entries(record.value.customValues).map(([key, value]) => [key, cut(value).text])),
        questions: record.value.source?.questions.map(question => ({ id: question.id, question: question.question })) ?? null,
        attachments: record.value.attachments.map(fromComposer), updatedAt: record.value.updatedAt,
      }] : []);
      const snooze = snoozes.get(threadId) ?? null;
      const priority = snooze ? "snoozed" : pins.has(threadId) ? "pinned" : "main";
      const folder = inFolder.thread.get(threadId) ?? null;
      if (priority === "main" && !folder && !drafts.length && !answers.length) return [];
      return [{ threadId: threadId as AppThreadView["threadId"], priority, snooze, folder, drafts, answers }];
    });
    const newThreadDrafts = !request.newThreadDrafts ? [] : snapshot.drafts.flatMap((draft): AppNewThreadDraft[] => {
      if (!UNSENT_PHASES.has(draft.phase) || draft.target.daemonId !== daemonId) return [];
      const prompt = cut(draft.prompt);
      return [{
        draftId: draft.id, projectId: draft.target.projectId, prompt: prompt.text, truncated: prompt.truncated,
        references: draft.references ?? [], attachments: draft.attachments.map(fromPresentation), runner: runner(draft.selection),
        priority: draft.snoozed ? "snoozed" : draft.pinned ? "pinned" : "main", folder: inFolder.draft.get(draft.id) ?? null,
        updatedAt: draft.updatedAt,
      }];
    });
    return { threads, newThreadDrafts };
  }

  /** The attachment must belong to one of `daemonId`'s threads or new-thread drafts; the copy lands in its caller's files. */
  async attachment(daemonId: DaemonId, request: AppAttachmentRequest) {
    const upload = (name: string, chunks: Iterable<Uint8Array>) => this.ports.deliver(daemonId, {
      threadId: request.callerThreadId, uploadId: `app-draft-${request.attachmentId}`, name, chunks,
    });
    const draft = this.ports.presentation.read().drafts.find(item => item.id === request.threadId && item.target.daemonId === daemonId);
    if (draft) {
      const item = draft.attachments.find(attachment => attachment.id === request.attachmentId);
      if (item?.kind === "projectFile") throw new Error(`That attachment is the project file ${item.path}; read it from the project.`);
      const content = item ? this.ports.presentation.readAttachment(draft.id, item.id) : undefined;
      if (!item || !content) throw new Error("No such attachment on that draft.");
      return await upload(fileName(item.id, content.file_name, content.media_type), (function* () {
        for (const chunk of content.chunks()) yield chunk.content;
      })());
    }
    for (const stored of await this.ports.state.readThreadDrafts(daemonId, new Set([request.threadId]))) {
      const item = stored.record.value.attachments.find(attachment => attachment.id === request.attachmentId);
      if (!item) continue;
      if (item.kind === "projectFile") throw new Error(`That attachment is the project file ${item.path}; read it from the project.`);
      const content = await this.ports.state.readBrowserAttachment(stored.browserStateId, attachmentIdentity(stored), item.id);
      if (!content) throw new Error("That attachment's content is gone.");
      return await upload(fileName(item.id, content.name, content.mediaType), content.chunks());
    }
    throw new Error("No such attachment on that thread's drafts in this app.");
  }
}
