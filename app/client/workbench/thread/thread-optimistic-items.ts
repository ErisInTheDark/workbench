/*
 * Exports:
 * - OptimisticInputPlacement/OptimisticInputStatus: optimistic user-input rendering state.
 * - isPendingInitialOptimisticInputItem: derive pre-admission connecting state from optimistic item truth.
 * - isUploadingOptimisticInputItem: detect optimistic input whose files are still travelling to the thread.
 * - isUndeliveredInitialOptimisticInputItem: detect visible initial input awaiting canonical transcript delivery.
 * - createOptimisticItem: the visible user-message item for one optimistic input.
 */

import type { ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getWorkbenchInputState, withWorkbenchInputState, type WorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";

type UserMessageItem = Extract<ThreadItem, { type: "userMessage" }>;

type OptimisticInputState = Extract<WorkbenchInputState, { kind: "optimistic" }>;
export type OptimisticInputPlacement = OptimisticInputState["placement"];
export type OptimisticInputStatus = OptimisticInputState["status"];

function cloneUserInput(input: UserInput): UserInput {
  switch (input.type) {
    case "text":
      return { text: input.text, text_elements: input.text_elements.map((element) => ({ byteRange: { ...element.byteRange }, placeholder: element.placeholder })), type: input.type };
    case "image":
      return { type: input.type, url: input.url };
    case "localImage":
      return { path: input.path, type: input.type };
    case "skill":
      return { name: input.name, path: input.path, type: input.type };
    case "mention":
    case "file":
      return { name: input.name, path: input.path, type: input.type };
  }
  throw new Error("Unsupported optimistic user input.");
}

export function isPendingInitialOptimisticInputItem(item: ThreadItem) {
  const input = getWorkbenchInputState(item);
  return input?.kind === "optimistic" && input.placement === "initial" && input.status === "pending";
}

export function isUploadingOptimisticInputItem(item: ThreadItem) {
  const input = getWorkbenchInputState(item);
  return input?.kind === "optimistic" && input.status === "uploading";
}

export function isUndeliveredInitialOptimisticInputItem(item: ThreadItem) {
  const input = getWorkbenchInputState(item);
  return input?.kind === "optimistic"
    && input.placement === "initial"
    && (input.status === "uploading" || input.status === "pending" || input.status === "sent");
}

export function createOptimisticItem(entry: {
  clientUserMessageId: string | null;
  handle: string;
  input: readonly UserInput[];
  placement: OptimisticInputPlacement;
  status: OptimisticInputStatus;
}): UserMessageItem {
  return withWorkbenchInputState({
    clientId: entry.clientUserMessageId,
    content: entry.input.map(cloneUserInput),
    id: entry.handle,
    type: "userMessage",
  }, { kind: "optimistic", placement: entry.placement, status: entry.status });
}
