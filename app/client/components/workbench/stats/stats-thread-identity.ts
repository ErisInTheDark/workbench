/*
 * Exports:
 * - statsThreadIdentity: the openable thread a stats row names, or null when its ids are invalid.
 */
import { ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";

export function statsThreadIdentity({ projectId, threadId }: { projectId: string; threadId: string | null }) {
  const project = ProjectIdSchema.safeParse(projectId).data;
  const thread = WorkbenchThreadIdSchema.safeParse(threadId).data;
  return project && thread ? { projectId: project, threadId: thread } : null;
}
