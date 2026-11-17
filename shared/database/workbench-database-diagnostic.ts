/*
 * Exports:
 * - WorkbenchDatabaseDiagnosticEventSchema/WorkbenchDatabaseDiagnosticEvent: bounded database lifecycle evidence.
 * - formatWorkbenchDatabaseDiagnostic: render one diagnostic only at a human log edge.
 */
import { z } from "workbench-shared/schema";

import { formatProcessLog } from "../process/process-log.ts";

export const WorkbenchDatabaseDiagnosticEventSchema = z.object({
  source: z.literal("database"),
  operation: z.string().min(1).transform(value =>
    value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 64)),
  phase: z.enum(["pending", "progress", "completed", "warning"]),
  level: z.enum(["info", "warn"]),
  detail: z.string().transform(value =>
    value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 500)),
  elapsedMs: z.number().finite().nonnegative().nullable(),
  progress: z.object({
    completed: z.number().finite().nonnegative(),
    total: z.number().finite().positive(),
    unit: z.string().min(1).max(32),
  }).strict().nullable(),
}).strict();

export type WorkbenchDatabaseDiagnosticEvent = z.infer<typeof WorkbenchDatabaseDiagnosticEventSchema>;

const PHASE_STATUS = { pending: "pending", progress: "copying", completed: "ok", warning: "warning" } as const;

export function formatWorkbenchDatabaseDiagnostic(event: WorkbenchDatabaseDiagnosticEvent) {
  return formatProcessLog({
    source: "DB", subject: event.operation, status: PHASE_STATUS[event.phase], detail: event.detail,
    ...event.elapsedMs === null || event.phase === "warning" ? {} : { elapsedMs: event.elapsedMs },
  });
}
