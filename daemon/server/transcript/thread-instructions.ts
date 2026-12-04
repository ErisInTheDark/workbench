/*
 * Exports:
 * - ThreadInstructionsFacts: what one thread's current session was given, as the thread instruction builder reports it.
 * - ThreadInstructionTokens/countThreadInstructionTokens: o200k counts of a session's instructions by top-level section, in document
 *   order, and of the wb tool specs its audience preloads, largest first.
 * - renderThreadInstructions: those facts as Markdown, input and token breakdown first and full instruction text after.
 */
import Gpt5TextTokens from "../lib/workbench/commands/gpt-5-text-tokens";
import { servedToolSpecText, type ServedToolSpec } from "../stats/WorkbenchToolCatalogueTokens";
import type WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";

export type ThreadInstructionsFacts = NonNullable<Awaited<ReturnType<WorkbenchThreadInstructionBuilder["delivered"]>>>;

type InstructionSource = "base" | "developer";

export interface ThreadInstructionTokens {
  /** Each total is its sections' sum, so the breakdown accounts for every counted token. */
  instructions: number;
  base: number;
  developer: number;
  sections: { source: InstructionSource; heading: string; tokens: number }[];
  /** Null when the served tool list could not be read. */
  tools: { total: number; specs: { name: string; tokens: number }[] } | null;
}

const SHOWN_SECTIONS = 12;
const SHOWN_TOOLS = 10;
const FENCE = /^(`{3,}|~{3,})/u;
const HEADING = /^#{1,2} \S/u;
/** Workbench wraps whole emitted blocks (skill catalogue, agent definition, project instructions) in snake_case tags. */
const WRAPPER_BLOCK = /^<[a-z]+(?:_[a-z]+)+(?:\s[^>]*)?>$/u;

function splitSections(text: string) {
  const sections: { heading: string; lines: string[] }[] = [{ heading: "(preamble)", lines: [] }];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) fence = fence ? null : marker;
    else if (!fence && (HEADING.test(line) || WRAPPER_BLOCK.test(line.trim()))) {
      sections.push({ heading: line.trim(), lines: [] });
    }
    sections.at(-1)!.lines.push(line);
  }
  return sections.filter(section => section.lines.join("").trim());
}

export function countThreadInstructionTokens(
  instructions: Pick<ThreadInstructionsFacts["rebuilt"], "baseInstructions" | "developerInstructions">,
  toolSpecs: readonly ServedToolSpec[] | null,
  count: (text: string) => number = text => Gpt5TextTokens.count(text),
): ThreadInstructionTokens {
  const sections = ([["base", instructions.baseInstructions], ["developer", instructions.developerInstructions]] as const)
    .flatMap(([source, text]) => splitSections(text ?? "").map(section => ({
      source, heading: section.heading, tokens: count(section.lines.join("\n")),
    })));
  const total = (source: InstructionSource) => sections.filter(section => section.source === source).reduce((sum, section) => sum + section.tokens, 0);
  const specs = toolSpecs?.map(spec => ({ name: spec.name, tokens: count(servedToolSpecText(spec)) })).sort((a, b) => b.tokens - a.tokens);
  const base = total("base");
  const developer = total("developer");
  return {
    instructions: base + developer, base, developer,
    sections,
    tools: specs ? { total: specs.reduce((sum, spec) => sum + spec.tokens, 0), specs } : null,
  };
}

function list(values: readonly string[] | undefined) {
  return values?.length ? values.join(", ") : "none";
}

function renderTokens(tokens: ThreadInstructionTokens) {
  const number = (value: number) => value.toLocaleString("en-NZ");
  const row = (value: number, label: string) => `  ${number(value).padStart(7)}  ${label}`;
  return [
    "## token breakdown (o200k_base; other providers' tokenizers count differently)",
    "",
    `instructions ${number(tokens.instructions)} (base ${number(tokens.base)}, developer ${number(tokens.developer)}); `
      + (tokens.tools ? `wb tool specs ${number(tokens.tools.total)} across ${tokens.tools.specs.length} tools` : "wb tool specs unavailable"),
    "not counted: provider system prompt and native tools, activated skills, compaction handoff",
    "",
    "largest sections",
    ...tokens.sections.toSorted((a, b) => b.tokens - a.tokens).slice(0, SHOWN_SECTIONS).map(section => row(section.tokens, `${section.source}  ${section.heading}`)),
    ...tokens.tools ? ["", "largest tool specs", ...tokens.tools.specs.slice(0, SHOWN_TOOLS).map(spec => row(spec.tokens, spec.name))] : [],
    "",
  ];
}

export function renderThreadInstructions(threadId: string, facts: ThreadInstructionsFacts, tokens: ThreadInstructionTokens) {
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
    ...renderTokens(tokens),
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
