/*
 * Exports:
 * - ReferenceLandingTarget: an existing sidebar thread or draft a dragged reference can land on.
 * - ReferenceLandingPorts: the writes a landing may make.
 * - appendPromptBlock: chain one block onto a prompt, each block ending in a `=====` bubble separator.
 * - draggedReference: the form of a composer reference that can leave its thread, or null when it cannot.
 * - ReferenceLanding: per-kind registry deciding what a dragged reference becomes on a thread, a draft or a new thread.
 */
import type { ComposerReference } from "workbench-shared/workbench/thread/composer-reference";
import { workbenchThreadTodoTitle } from "workbench-shared/workbench/thread/thread-todo";
import type { WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchDraggedReference, WorkbenchThreadDragAction } from "../layout/workbench-drag";
import type { NewThreadSeed } from "./new-thread-reference-seeds";

export type ReferenceLandingTarget = Extract<WorkbenchThreadTarget, { kind: "draft" | "provider" }>;

export interface ReferenceLandingPorts {
  addTodo(threadId: string, text: string, required: boolean): Promise<void>;
  appendDraftPrompt(target: ReferenceLandingTarget, block: string): Promise<void>;
  attachDraftReference(target: ReferenceLandingTarget, reference: Exclude<WorkbenchDraggedReference, { kind: "todo" }>): Promise<void>;
}

interface Landing<Reference extends WorkbenchDraggedReference> {
  action: WorkbenchThreadDragAction;
  label: (reference: Reference) => string;
  /** Landing on this target stores the reference in the target's composer draft, which needs app state that keeps references. */
  storesDraftReference: (target: ReferenceLandingTarget) => boolean;
  verb: (target: ReferenceLandingTarget) => string;
  onThread: (reference: Reference, target: ReferenceLandingTarget, ports: ReferenceLandingPorts) => Promise<void>;
  newThread: (reference: Reference) => Partial<NewThreadSeed>;
}

const SEPARATOR_LINE = "=====";

export function appendPromptBlock(prompt: string, block: string) {
  const head = prompt.trimEnd();
  const lead = !head ? "" : head === SEPARATOR_LINE || head.endsWith(`\n${SEPARATOR_LINE}`) ? `${head}\n\n` : `${head}\n\n${SEPARATOR_LINE}\n\n`;
  return `${lead}${block.trim()}\n\n${SEPARATOR_LINE}\n\n`;
}

function draftAttachment<Reference extends Exclude<WorkbenchDraggedReference, { kind: "todo" }>>(
  action: WorkbenchThreadDragAction, label: (reference: Reference) => string,
): Landing<Reference> {
  return {
    action,
    label,
    storesDraftReference: () => true,
    verb: () => "attach to",
    onThread: (reference, target, ports) => ports.attachDraftReference(target, reference),
    newThread: reference => ({ references: [reference] }),
  };
}

type Landings = { [Kind in WorkbenchDraggedReference["kind"]]: Landing<Extract<WorkbenchDraggedReference, { kind: Kind }>> };

const LANDINGS: Landings = {
  feedback: draftAttachment("feedback", reference => reference.title),
  updateIssue: draftAttachment("issue", () => "Update issue"),
  // A todo belongs to one thread's list: it becomes the target's own todo, or prompt text where no todo list exists yet.
  todo: {
    action: "todo",
    label: reference => `#${reference.id} ${workbenchThreadTodoTitle(reference.text) ?? reference.text.split("\n")[0]!}`,
    storesDraftReference: () => false,
    verb: target => target.kind === "provider" ? "add todo to" : "add to",
    onThread: (reference, target, ports) => target.kind === "provider"
      ? ports.addTodo(target.threadId, reference.text, reference.required)
      : ports.appendDraftPrompt(target, reference.text),
    newThread: reference => ({ promptBlocks: [reference.text] }),
  },
};

function landingFor<Reference extends WorkbenchDraggedReference>(reference: Reference) {
  return LANDINGS[reference.kind] as Landing<Reference>;
}

/** Message text drops a feedback report's daemon; it is only draggable once the caller can say where the report lives. */
export function draggedReference(reference: ComposerReference, feedbackDaemonId: (id: number) => string | null): WorkbenchDraggedReference | null {
  if (reference.kind !== "feedback") return reference;
  const daemonId = reference.daemonId ?? feedbackDaemonId(reference.id);
  return daemonId ? { ...reference, daemonId } : null;
}

export const ReferenceLanding = {
  action: (reference: WorkbenchDraggedReference) => landingFor(reference).action,
  label: (reference: WorkbenchDraggedReference) => landingFor(reference).label(reference),
  canLandOn: (reference: WorkbenchDraggedReference, target: ReferenceLandingTarget, draftReferencesSupported: boolean) =>
    draftReferencesSupported || !landingFor(reference).storesDraftReference(target),
  preview: (reference: WorkbenchDraggedReference, target: ReferenceLandingTarget, title: string) => ({
    action: landingFor(reference).action, label: `${landingFor(reference).verb(target)} ${title}`,
  }),
  onThread: (reference: WorkbenchDraggedReference, target: ReferenceLandingTarget, ports: ReferenceLandingPorts) =>
    landingFor(reference).onThread(reference, target, ports),
  newThread: (reference: WorkbenchDraggedReference) => landingFor(reference).newThread(reference),
};
