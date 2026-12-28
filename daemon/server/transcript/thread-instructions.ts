/*
 * Exports:
 * - ThreadInstructionsFacts: what one thread's current session was given, as the thread instruction builder reports it.
 * - splitSections: instruction text cut at top-level headings and Workbench's wrapper blocks, outside code fences.
 * - ThreadInstructionTokens/countThreadInstructionTokens: o200k counts of a session's instructions by top-level section, in document
 *   order, and of the wb tool specs its audience preloads, largest first.
 * - SentPromptAnalysis/analyseSentPrompt: what a provider recorded sending, counted and split into Workbench's text and what the provider
 *   added, with tools split into Workbench's and native ones.
 * - ThreadSentPromptRead: that analysis, or why the provider's record could not be read.
 * - renderThreadInstructions: those facts as Markdown, input, token breakdown and provider-sent summary first, full instruction text
 *   only on request, then the provider's additions.
 */
import type { WorkbenchProviderSentPrompt } from "workbench-shared/workbench/provider/provider-thread";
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

export function splitSections(text: string) {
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

type WorkbenchPart = InstructionSource;

interface SentTool { namespace: string; name: string; tokens: number; spec: string }

export interface SentPromptAnalysis {
  source: string;
  system: { tokens: number; matchesBase: boolean; text: string } | null;
  /** `workbench` names the Workbench texts a message carries; `added` is everything else in it. */
  messages: { role: "developer" | "user"; tokens: number; workbench: WorkbenchPart[]; added: string }[];
  /** Largest first. */
  tools: { native: SentTool[]; workbench: SentTool[] };
  /** Every counted part above. */
  total: number;
}

export type ThreadSentPromptRead = { analysis: SentPromptAnalysis } | { unavailable: string };

export function analyseSentPrompt(
  sent: WorkbenchProviderSentPrompt,
  instructions: Pick<ThreadInstructionsFacts["rebuilt"], "baseInstructions" | "developerInstructions">,
  count: (text: string) => number = text => Gpt5TextTokens.count(text),
): SentPromptAnalysis {
  const workbenchTexts = ([["base", instructions.baseInstructions], ["developer", instructions.developerInstructions]] as const)
    .flatMap(([part, text]) => text?.trim() ? [{ part, text: text.trim() }] : []);
  const messages = sent.messages.map(message => {
    let added = message.text;
    const workbench: WorkbenchPart[] = [];
    for (const { part, text } of workbenchTexts) {
      if (!added.includes(text)) continue;
      workbench.push(part);
      added = added.replace(text, "");
    }
    return { role: message.role, tokens: count(message.text), workbench, added: added.trim() };
  });
  const tools = sent.tools.map(tool => ({ ...tool, tokens: count(tool.spec) })).sort((a, b) => b.tokens - a.tokens);
  const strip = ({ workbench: _workbench, ...tool }: (typeof tools)[number]): SentTool => tool;
  const system = sent.system === null ? null : {
    tokens: count(sent.system), matchesBase: sent.system.trim() === instructions.baseInstructions?.trim(), text: sent.system,
  };
  return {
    source: sent.source,
    system,
    messages,
    tools: { native: tools.filter(tool => !tool.workbench).map(strip), workbench: tools.filter(tool => tool.workbench).map(strip) },
    total: (system?.tokens ?? 0) + messages.reduce((sum, message) => sum + message.tokens, 0) + tools.reduce((sum, tool) => sum + tool.tokens, 0),
  };
}

function list(values: readonly string[] | undefined) {
  return values?.length ? values.join(", ") : "none";
}

const number = (value: number) => value.toLocaleString("en-NZ");
const row = (value: number, label: string) => `  ${number(value).padStart(7)}  ${label}`;
const toolName = (tool: SentTool) => tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name;
const toolTotal = (tools: readonly SentTool[]) => tools.reduce((sum, tool) => sum + tool.tokens, 0);

function messageOrigin(message: SentPromptAnalysis["messages"][number], provider: string) {
  return [...message.workbench.map(part => `workbench ${part}`), ...message.added ? [`${provider}-added`] : []].join(" + ") || "empty";
}

function renderSentSummary(sent: ThreadSentPromptRead, provider: string) {
  if ("unavailable" in sent) return [`## what ${provider} sent`, "", `unavailable: ${sent.unavailable}`, ""];
  const { analysis } = sent;
  const { native, workbench } = analysis.tools;
  return [
    `## what ${provider} sent (${analysis.source})`,
    "",
    `total ${number(analysis.total)}`,
    analysis.system
      ? `system prompt ${number(analysis.system.tokens)}: ${analysis.system.matchesBase ? "same as workbench base" : `differs from workbench base (shown in full below)`}`
      : "system prompt: none recorded",
    "",
    "context messages",
    ...analysis.messages.map((message, index) => row(message.tokens, `${index + 1} ${message.role.padEnd(9)} ${messageOrigin(message, provider)}`)),
    "",
    `tools ${number(toolTotal(native) + toolTotal(workbench))} (native ${number(toolTotal(native))} across ${native.length}, workbench ${number(toolTotal(workbench))} across ${workbench.length})`,
    "native tools",
    ...native.map(tool => row(tool.tokens, toolName(tool))),
    "largest workbench tools",
    ...workbench.slice(0, SHOWN_TOOLS).map(tool => row(tool.tokens, toolName(tool))),
    "",
  ];
}

/** Workbench's own text appears once, in the instruction sections; only what the provider added or changed is repeated here. */
function renderSentText(sent: ThreadSentPromptRead, provider: string) {
  if ("unavailable" in sent) return [];
  const { analysis } = sent;
  const added = analysis.messages.flatMap((message, index) => message.added
    ? [`### message ${index + 1} (${message.role})`, "", message.added, ""] : []);
  return [
    ...analysis.system && !analysis.system.matchesBase ? [`## ${provider} system prompt`, "", analysis.system.text, ""] : [],
    ...added.length ? [`## ${provider}-added context`, "", ...added] : [],
    ...analysis.tools.native.length
      ? ["## native tool specs", "", ...analysis.tools.native.flatMap(tool => [`### ${toolName(tool)}`, "", tool.spec, ""])] : [],
  ];
}

function renderTokens(tokens: ThreadInstructionTokens, providerCounted: boolean) {
  return [
    "## token breakdown (o200k_base; other providers' tokenizers count differently)",
    "",
    `instructions ${number(tokens.instructions)} (base ${number(tokens.base)}, developer ${number(tokens.developer)}); `
      + (tokens.tools ? `wb tool specs ${number(tokens.tools.total)} across ${tokens.tools.specs.length} tools` : "wb tool specs unavailable"),
    providerCounted
      ? "not counted: activated skills, compaction handoff"
      : "not counted: provider system prompt and native tools, activated skills, compaction handoff",
    "",
    "largest sections",
    ...tokens.sections.toSorted((a, b) => b.tokens - a.tokens).slice(0, SHOWN_SECTIONS).map(section => row(section.tokens, `${section.source}  ${section.heading}`)),
    ...tokens.tools ? ["", "largest tool specs", ...tokens.tools.specs.slice(0, SHOWN_TOOLS).map(spec => row(spec.tokens, spec.name))] : [],
    "",
  ];
}

/** The rebuilt instruction text dwarfs everything else, so it prints only on request. */
export function renderThreadInstructions(
  threadId: string, facts: ThreadInstructionsFacts, tokens: ThreadInstructionTokens, sent: ThreadSentPromptRead, options: { text: boolean },
) {
  const { context, rebuilt } = facts;
  const instructionText = options.text ? [
    "## base instructions",
    "",
    rebuilt.baseInstructions ?? "(none)",
    "",
    "## developer instructions",
    "",
    rebuilt.developerInstructions ?? "(none)",
    "",
  ] : ["base and developer instruction text: pass --text", ""];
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
      : `rebuild: differs (now ${rebuilt.hash}); instruction sources changed since delivery, so counts and text are the current rebuild`,
    "",
    ...renderTokens(tokens, "analysis" in sent),
    ...renderSentSummary(sent, context.harness),
    ...instructionText,
    ...renderSentText(sent, context.harness),
  ].join("\n");
}
