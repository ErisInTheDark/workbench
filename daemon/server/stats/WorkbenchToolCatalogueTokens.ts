/*
 * Exports:
 * - WorkbenchToolPromptCost: average always-on prompt tokens per wb tool (served spec and `<docs>` text) across providers.
 * - ServedToolSpec/servedToolSpecText: one preloaded tool as its MCP listing serves it, and the text its prompt cost is counted from.
 * - WorkbenchToolCatalogueTokensOptions: tool spec, instruction catalogue, instruction source and tokenizer ports.
 * - default WorkbenchToolCatalogueTokens: count each wb tool's prompt cost, recounting only when specs or instruction sources change.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import Gpt5TextTokens from "../lib/workbench/commands/gpt-5-text-tokens";
import { collectWorkbenchInstructionToolDocs } from "../lib/workbench/instructions/instruction-tool-docs";
import { formatWorkbenchToolReference, listWorkbenchInstructionToolFamily, servesWorkbenchInstructionTool, type WorkbenchInstructionTool } from "../lib/workbench/instructions/instruction-tool-reference";

export interface WorkbenchToolPromptCost {
  readonly docsTokens: number;
  readonly specTokens: number;
  readonly tools: ReadonlyMap<string, { readonly docsTokens: number; readonly specTokens: number }>;
}

export interface ServedToolSpec {
  readonly description?: string;
  readonly inputSchema: unknown;
  readonly name: string;
}

export function servedToolSpecText(spec: ServedToolSpec) {
  return `${spec.name}\n${spec.description ?? ""}\n${JSON.stringify(spec.inputSchema)}`;
}

export interface WorkbenchToolCatalogueTokensOptions {
  /** Providers whose served catalogues are averaged. */
  readonly harnesses: readonly WorkbenchHarness[];
  readonly readToolSpecs: (harness: WorkbenchHarness) => Promise<readonly ServedToolSpec[]>;
  readonly readInstructionTools: () => Promise<readonly WorkbenchInstructionTool[]>;
  readonly readInstructionSources: () => Promise<readonly { readonly content: string; readonly relativePath: string }[]>;
  readonly count?: (text: string) => number;
}

/** Skills reach agents only when activated and templates document syntax, so neither is always-on prompt. */
function isAlwaysOnSource(relativePath: string) {
  return !relativePath.startsWith("skills/") && !relativePath.endsWith(".template.md");
}

export default class WorkbenchToolCatalogueTokens {
  #cached: { key: string; value: WorkbenchToolPromptCost } | null = null;

  constructor(private readonly options: WorkbenchToolCatalogueTokensOptions) {}

  async read(): Promise<WorkbenchToolPromptCost> {
    const [catalogue, allSources, ...served] = await Promise.all([
      this.options.readInstructionTools(),
      this.options.readInstructionSources(),
      ...this.options.harnesses.map((harness) => this.options.readToolSpecs(harness)),
    ]);
    const sources = allSources.filter(({ relativePath }) => isAlwaysOnSource(relativePath));
    // A typical root thread has no optional local capabilities enabled.
    const instructionTools = catalogue.filter(({ requiresCapability }) => !requiresCapability);
    // Counting is the expensive part; the inputs are cheap to read and compare as one signature.
    const specTexts = served.map((specs) => specs.map(servedToolSpecText));
    const key = [
      this.options.harnesses.join(","),
      instructionTools.map(({ id }) => id).join(","),
      ...specTexts.flat(),
      ...sources.map(({ content, relativePath }) => `${relativePath}\n${content}`),
    ].join("\0");
    if (this.#cached?.key === key) return this.#cached.value;

    const count = this.options.count ?? ((text: string) => Gpt5TextTokens.count(text));
    const totals = new Map<string, { docsTokens: number; specTokens: number }>();
    const add = (tool: string, field: "docsTokens" | "specTokens", tokens: number) => {
      const entry = totals.get(tool) ?? { docsTokens: 0, specTokens: 0 };
      entry[field] += tokens / Math.max(1, this.options.harnesses.length);
      totals.set(tool, entry);
    };
    this.options.harnesses.forEach((harness, index) => {
      served[index]!.forEach((spec, specIndex) => add(spec.name, "specTokens", count(specTexts[index]![specIndex]!)));
      const docs = collectWorkbenchInstructionToolDocs(sources, {
        // A typical root thread: one project root, no model-specific guidance.
        facts: { workspace: new Set(["project"]) },
        harness,
        model: null,
        resolveTool: (id, args) => formatWorkbenchToolReference(id, args, harness, instructionTools),
        servesTool: (id) => servesWorkbenchInstructionTool(id, instructionTools),
        shell: process.platform === "win32" ? "pwsh" : "bash",
      });
      // Shared docs split evenly across gate ids, then across each id's subtools, so per-tool figures sum to the real cost.
      for (const region of docs) {
        const tokens = count(region.text) / region.tools.length;
        for (const gate of region.tools) {
          const family = listWorkbenchInstructionToolFamily(gate, instructionTools);
          const members = family.length ? family : [gate];
          for (const tool of members) add(tool, "docsTokens", tokens / members.length);
        }
      }
    });
    const value: WorkbenchToolPromptCost = {
      docsTokens: [...totals.values()].reduce((sum, { docsTokens }) => sum + docsTokens, 0),
      specTokens: [...totals.values()].reduce((sum, { specTokens }) => sum + specTokens, 0),
      tools: totals,
    };
    this.#cached = { key, value };
    return value;
  }
}
