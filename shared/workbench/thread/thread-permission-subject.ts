/*
 * Exports:
 * - WorkbenchPermissionSubjectSchema/WorkbenchPermissionSubject: what one permission questionnaire asks about: an MCP tool to enable, a
 *   server link to open, a server to connect or register, an MCP event subscription, or a remote network target.
 * - WorkbenchPermissionSubject: namespace reading a stored subject JSON and keeping only what answered history may keep.
 */
import { z } from "workbench-shared/schema";

import { NetworkTargetSchema } from "../network/network-access.ts";

export const WorkbenchPermissionSubjectSchema = z.discriminatedUnion("kind", [
  /** The MCP server tool an enable request is about. */
  z.object({
    kind: z.literal("mcpTool"), server: z.string().min(1), tool: z.string().min(1), title: z.string().nullable(), description: z.string(),
  }).strict(),
  /** The server link a sign-in request asks the user to open; `url` is kept only while pending. */
  z.object({ kind: z.literal("mcpAuthorization"), server: z.string().min(1), host: z.string().min(1), url: z.string().url().optional() }).strict(),
  /** The server URL an agent asks to connect for its turn. */
  z.object({ kind: z.literal("mcpConnection"), server: z.string().min(1), url: z.string().url() }).strict(),
  /** The cli server command line an agent asks to add for good; `project` runs from the asking thread's folder, `global` from home. */
  z.object({
    kind: z.literal("mcpRegistration"), server: z.string().min(1), commandLine: z.string().min(1), scope: z.enum(["project", "global"]),
  }).strict(),
  /**
   * The MCP event an agent asks to subscribe its thread to, with its canonical arguments JSON and hourly delivery limit, whether it would
   * keep the daemon awake, and the filter command it would run as the thread on each batch.
   */
  z.object({
    kind: z.literal("mcpSubscription"), server: z.string().min(1), event: z.string().min(1), description: z.string(),
    arguments: z.string(), maxPerHour: z.number().int().positive(), keepAwake: z.literal(true).optional(), filter: z.string().min(1).optional(),
  }).strict(),
  /** The remote thread, folder or feedback source a network prompt asks to reach. */
  z.object({ kind: z.literal("network"), target: NetworkTargetSchema }).strict(),
]);
export type WorkbenchPermissionSubject = z.infer<typeof WorkbenchPermissionSubjectSchema>;

export namespace WorkbenchPermissionSubject {
  /** A stored subject, or null when it no longer conforms. */
  export function read(json: string | null | undefined): WorkbenchPermissionSubject | null {
    if (!json) return null;
    try {
      const parsed = WorkbenchPermissionSubjectSchema.safeParse(JSON.parse(json));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** What answered history keeps: a sign-in link is one-time, so only its host stays. */
  export function answered(subject: WorkbenchPermissionSubject): WorkbenchPermissionSubject {
    if (subject.kind !== "mcpAuthorization" || subject.url === undefined) return subject;
    const { url: _oneTime, ...kept } = subject;
    return kept;
  }
}
