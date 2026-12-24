/*
 * Exports:
 * - CLIENT_LOG_PATH: the app endpoint browsers post diagnostics to.
 * - ClientLogRecordSchema/ClientLogRecord: a structured browser log line (subject, status, detail, call-site trace).
 * - ClientLogEntrySchema/ClientLogEntry: one posted entry, a console capture or a structured record.
 * - ClientLogBatchSchema/MAX_CLIENT_LOG_BATCH: one posted batch of entries and its size cap.
 */
import { z } from "workbench-shared/schema";
import type { ProcessLogStatus } from "./process-log.ts";

export const CLIENT_LOG_PATH = "/api/workbench-client-log";
export const MAX_CLIENT_LOG_BATCH = 100;
const MAX_MESSAGE = 8_000;

const CLIENT_LOG_STATUSES = ["kept", "replaced"] as const satisfies readonly ProcessLogStatus[];

const ConsoleCaptureSchema = z.object({
  level: z.enum(["warn", "error"]),
  message: z.string().min(1).max(MAX_MESSAGE),
});

export const ClientLogRecordSchema = z.object({
  subject: z.string().min(1).max(200),
  status: z.enum(CLIENT_LOG_STATUSES),
  detail: z.string().max(MAX_MESSAGE).optional(),
  trace: z.string().max(MAX_MESSAGE).optional(),
});
export type ClientLogRecord = z.infer<typeof ClientLogRecordSchema>;

export const ClientLogEntrySchema = z.union([ConsoleCaptureSchema, ClientLogRecordSchema]);
export type ClientLogEntry = z.infer<typeof ClientLogEntrySchema>;

export const ClientLogBatchSchema = z.object({
  entries: z.array(ClientLogEntrySchema).max(MAX_CLIENT_LOG_BATCH),
});
