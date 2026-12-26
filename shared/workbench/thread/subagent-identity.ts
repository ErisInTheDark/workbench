/*
 * Exports:
 * - WorkbenchSubagentIdentitySchema/WorkbenchSubagentIdentity: what naming and colouring a subagent needs, recorded in the
 *   results of the calls that touch it, so transcripts keep both after the family list forgets a settled child.
 * - SUBAGENT_IDENTITIES_KEY: the result field carrying identities, in daemon answers and MCP structured content.
 * - subagentIdentity: a relationship's identity.
 * - readSubagentIdentities: the identities a tool result's structured content carries, or none.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";

export const WorkbenchSubagentIdentitySchema = z.object({
  directSubagentIndex: z.number().int().min(0),
  name: z.string().min(1),
  parentThreadId: z.string().min(1),
  threadId: z.string().min(1),
});

export type WorkbenchSubagentIdentity = z.infer<typeof WorkbenchSubagentIdentitySchema>;

export const SUBAGENT_IDENTITIES_KEY = "subagentIdentities";

const IdentitiesResultSchema = z.object({ [SUBAGENT_IDENTITIES_KEY]: z.array(WorkbenchSubagentIdentitySchema) });

export function subagentIdentity(
  relationship: Pick<WorkbenchSubagentRelationship, "directSubagentIndex" | "name" | "parentThreadId" | "threadId">,
): WorkbenchSubagentIdentity {
  const { directSubagentIndex, name, parentThreadId, threadId } = relationship;
  return { directSubagentIndex, name, parentThreadId, threadId };
}

export function readSubagentIdentities(structuredContent: unknown): WorkbenchSubagentIdentity[] {
  // Most results carry no identities; a failed parse builds a whole error report, so only candidates are parsed.
  if (typeof structuredContent !== "object" || structuredContent === null
    || !Array.isArray((structuredContent as Record<string, unknown>)[SUBAGENT_IDENTITIES_KEY])) return [];
  const parsed = IdentitiesResultSchema.safeParse(structuredContent);
  return parsed.success ? parsed.data[SUBAGENT_IDENTITIES_KEY] : [];
}
