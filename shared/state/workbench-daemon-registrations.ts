/*
 * Exports:
 * - WorkbenchDaemonRegistrationSchema/WorkbenchDaemonRegistration: durable peer-to-browser registration mapping.
 * - WorkbenchClientStateProjectAliasesSchema: app-owned source-qualified canonical project addresses.
 */
import { z } from "workbench-shared/schema";
import { DaemonIdSchema } from "../workbench/identity.ts";
import { WorkbenchProjectAliasSchema } from "../workbench/project/project-state.ts";

export const WorkbenchDaemonRegistrationSchema = z.object({
  id: z.string().min(1),
  daemonId: DaemonIdSchema.nullable(),
  kind: z.enum(["local", "remote"]),
}).strict();
export type WorkbenchDaemonRegistration = z.infer<typeof WorkbenchDaemonRegistrationSchema>;

export const WorkbenchClientStateProjectAliasesSchema = z.array(z.object({
  daemonRegistrationId: z.string().min(1),
  aliases: z.array(WorkbenchProjectAliasSchema),
}).strict()).default([]);
