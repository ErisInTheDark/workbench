/*
 * Exports:
 * - ThreadInstructionsFacts: what one thread's current session was given, as the thread instruction builder reports it.
 * - renderThreadInstructions: those facts as Markdown, input first and full instruction text after.
 */
import type WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";

export type ThreadInstructionsFacts = NonNullable<Awaited<ReturnType<WorkbenchThreadInstructionBuilder["delivered"]>>>;

function list(values: readonly string[] | undefined) {
  return values?.length ? values.join(", ") : "none";
}

export function renderThreadInstructions(threadId: string, facts: ThreadInstructionsFacts) {
  const { context, rebuilt } = facts;
  return [
    `thread ${threadId}`,
    `harness: ${context.harness}`,
    `model: ${context.model ?? "none"}`,
    `agent: ${context.agentPath ?? "default"}`,
    `workflows: ${list(context.workflowIds)}`,
    `subagent: ${context.subagentName ?? "no"}`,
    `cwd: ${context.cwd ?? "none"}`,
    `skills: ${list(context.skills?.map(skill => skill.name))}`,
    `delivered hash: ${facts.hash}`,
    facts.matches
      ? "rebuild: matches what was delivered"
      : `rebuild: differs (now ${rebuilt.hash}); instruction sources changed since delivery, so the text below is the current rebuild`,
    "",
    "## base instructions",
    "",
    rebuilt.baseInstructions ?? "(none)",
    "",
    "## developer instructions",
    "",
    rebuilt.developerInstructions ?? "(none)",
    "",
  ].join("\n");
}
