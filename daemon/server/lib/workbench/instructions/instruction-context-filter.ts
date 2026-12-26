/*
 * Exports:
 * - WORKBENCH_INSTRUCTION_WORKSPACE_FACTS/WorkbenchInstructionWorkspaceFact: `<workspace:…>` selector values (project, daemon, multi-root).
 * - WorkbenchInstructionFacts: one caller's workspace facts.
 * - WorkbenchInstructionFilterContext/WorkbenchInstructionFilterWarning: trusted final-payload selector inputs and bounded recovery warnings.
 * - stripWorkbenchInstructionHtmlComments: remove source comments outside Markdown fences while preserving line structure.
 * - filterWorkbenchInstructionContent: strip comments, apply selectors, `<if check="…">` runtime slot checks, `<docs tools>` tool gates, `<else>` fallbacks and provider tool references, drop `<proof-of-work>` checklist tags, render `<mode>` declarations as sentences, and collapse inline wrapper regions.
 * - collectWorkbenchInstructionModes: read every `<mode>` an instruction source declares, regardless of selectors.
 * - collectWorkbenchInstructionProofOfWork: read every `<proof-of-work>` checklist an instruction source declares, regardless of selectors.
 * - formatWorkbenchInstructionFilterWarning: render one bounded source diagnostic with ANSI emphasis.
 */

import os from "node:os";
import { ProviderKeySchema } from "workbench-shared/workbench/provider/provider-key";
import type { ProofOfWorkChecklist } from "workbench-shared/workbench/thread/proof-of-work";
import { MODE_AFTER, ModeAfterSchema, ModeIconSchema, type WorkflowMode } from "workbench-shared/workbench/thread/workflow-modes";

import type { WorkbenchHarness } from "workbench-shared/types";
import { evaluateInstructionCheck, parseInstructionCheck, type InstructionCheck } from "./instruction-check-expression";
import type { InstructionSourceSpan, RenderedInstructionContent } from "./instruction-file-generation";
import { closesMarkdownFence, readMarkdownFence, skipMarkdownCodeSpan, type MarkdownFence } from "./markdown-code";
import { isJsonObjectText, WORKBENCH_TOOL_REFERENCE_TAG } from "./tool-reference-markup";

/** `available` and `setting` are retired: their tags still parse so they strip with a warning instead of leaking into payloads. */
type SelectorAxis = "available" | "docs" | "else" | "gate" | "harness" | "if" | "model" | "proof" | "setting" | "shell" | "role" | "tool" | "workspace" | "wrapper";
type WorkbenchShell = "bash" | "pwsh";

export const WORKBENCH_INSTRUCTION_WORKSPACE_FACTS = ["project", "daemon", "multi-root"] as const;
export type WorkbenchInstructionWorkspaceFact = typeof WORKBENCH_INSTRUCTION_WORKSPACE_FACTS[number];
export interface WorkbenchInstructionFacts {
  readonly workspace: ReadonlySet<WorkbenchInstructionWorkspaceFact>;
}

export interface WorkbenchInstructionFilterContext {
  facts: WorkbenchInstructionFacts;
  field: string;
  harness: WorkbenchHarness;
  model: string | null;
  role?: "agent" | "voice-to-text";
  onWarning: (warning: WorkbenchInstructionFilterWarning) => void;
  /** Receives each rendered line inside a `<docs>` region with its innermost region's tools; prompt-cost accounting only. */
  onDocsLine?: (tools: readonly string[], line: string) => void;
  /** Formats a `<tool id args>` reference from the caller's visible catalogue, as Markdown code; null when not visible. */
  resolveTool?: (id: string, args: string | null) => string | null;
  /** Whether the caller sees a tool or any of its subtools; `<docs>` regions render only when one of their tools is served. */
  servesTool?: (id: string) => boolean;
  shell: WorkbenchShell;
  /** Runtime slot values `<if>` tests; absent where Workbench renders without values, such as instruction prefixes. */
  slots?: Readonly<Record<string, string>>;
  sourceSections?: readonly RenderedInstructionContent[];
}

export interface WorkbenchInstructionFilterWarning {
  column: number;
  field: string;
  length: number;
  line: number;
  message: string;
  path: string;
  recovery: "crossed" | "fenced" | "malformed" | "unclosed" | "unmatched";
  source: string;
}

interface SelectorControl {
  axis: SelectorAxis;
  closing: boolean;
  /** `<else>` only: whether no earlier sibling selector in its `<>` rendered. */
  elseIncluded?: boolean;
  matchMode: "exact" | "regex";
  /** `<>` only: whether a selector directly inside it has rendered so far. */
  matched?: boolean;
  neutral: boolean;
  pattern: RegExp | null;
  value: string;
  /** `<tool>` only: its `args` JSON object text, as written. */
  args?: string | null;
  /** `<if>` openers only: the parsed check, null when it does not parse. */
  check?: InstructionCheck | null;
}
interface SelectorTag {
  control: SelectorControl;
  end: number;
  line: number;
  start: number;
}
interface Fence extends MarkdownFence { include?: boolean }

const SELECTOR_TAG = /<(\/)?(available|harness|model|shell|role|workspace|setting):([^<>]+)>/uy;
const MODEL_MATCHES_TAG = /<model matches="([^"\n]+)">/uy;
const MODEL_NAME_CLOSE_TAG = /<\/model>/uy;
const MODEL_ATTR_CLOSE_TAG = /<\/model(\s[^>]*)>/uy;
const WRAPPER_TAG = /<(\/)?>/uy;
const ELSE_TAG = /<(\/)?else>/uy;
/** The same markup agent messages use, so one formatter renders both. */
const TOOL_TAG = WORKBENCH_TOOL_REFERENCE_TAG;
const DOCS_OPEN_TAG = /<docs tools="([a-z][a-z0-9_]*(?: [a-z][a-z0-9_]*)*)">/uy;
const DOCS_CLOSE_TAG = /<\/docs>/uy;
const IF_OPEN_TAG = /<if check="([^"\n]+)">/uy;
const IF_CLOSE_TAG = /<\/if>/uy;
const MODE_NAMES = "[A-Za-z][A-Za-z0-9_-]*(?: [A-Za-z][A-Za-z0-9_-]*)*";
const FAMILY_NAMES = "[a-z][a-z0-9_]*(?: [a-z][a-z0-9_]*)*";
const DENY_TOKENS = "[a-z][a-z0-9_]*(?::[a-z]+)?(?: [a-z][a-z0-9_]*(?::[a-z]+)?)*";
/** Attributes are optional but ordered, so one declaration always reads the same way. */
const MODE_TAG = new RegExp(
  `<mode name="([A-Za-z][A-Za-z0-9_-]*)"(?: icon="([a-z]+)")?(?: color="([a-z]+|#[0-9a-f]{3,8})")?(?: proofs="(${FAMILY_NAMES})")?`
    + `(?: reset-on="(${MODE_NAMES})")?(?: from="(${MODE_NAMES})")?(?: after="(message|parent-message)")?(?: status="(completed)")?`
    + `(?: asks="([a-z][a-z0-9_]*)")?(?: deny="(${DENY_TOKENS})")?\\s*/>`,
  "uy",
);
const PROOF_OPEN_TAG = /<proof-of-work id="([a-z][a-z0-9_]*)"( hidden)?>/uy;
const PROOF_CLOSE_TAG = /<\/proof-of-work>/uy;
/** A top-level checklist item: `- [ ] **Label [family.item]:**`, the colon optional. */
const PROOF_ITEM = /^- \[ \] \*\*(.+?) \[(([a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*)\]:?\*\*/u;
const SELECTOR_LOOKALIKE = /^\s*<\/?(?:available|docs|else|harness|if|model|mode|proof-of-work|setting|shell|role|tool|workspace)(?::|\s|>)/u;
const MODEL_VALUE = /^[^\s<>]{1,200}$/u;
const MAX_MODEL_REGEX_LENGTH = 200;
const WORKSPACE_FACTS = new Set<string>(WORKBENCH_INSTRUCTION_WORKSPACE_FACTS);
const ANSI_RED = "\u001b[31m";
const ANSI_YELLOW = "\u001b[33m";
const ANSI_RESET = "\u001b[0m";
const MAX_WARNING_PATH_LENGTH = 500;
const MAX_WARNING_POINTER_LENGTH = 120;
const MAX_WARNING_SOURCE_LENGTH = 240;
const MAX_WARNING_VALUE_LENGTH = 120;

interface LocatedInstructionSourceSpan extends InstructionSourceSpan {
  readonly generatedStart: number;
}

function findLastMatchingIndex<T>(values: readonly T[], predicate: (value: T) => boolean) {
  for (let index = values.length - 1; index >= 0; index -= 1) if (predicate(values[index] as T)) return index;
  return -1;
}

// Closing tags repeat their name but never attributes or values, so a valueless closer such as
// `</model>` pairs with the innermost opener of the same tag name.
function pairsWithCloser(opened: SelectorControl, closing: SelectorControl) {
  return opened.axis === closing.axis
    && opened.matchMode === closing.matchMode
    && (closing.value === "" || opened.value === closing.value);
}

function scanSelectorTags(line: string, lineIndex: number, onMalformed: (column: number) => void) {
  const tags: SelectorTag[] = [];
  for (let index = 0; index < line.length;) {
    if (line[index] === "`") { index = skipMarkdownCodeSpan(line, index); continue; }
    if (line[index] !== "<") { index += 1; continue; }
    TOOL_TAG.lastIndex = index;
    const toolMatch = TOOL_TAG.exec(line);
    if (toolMatch) {
      tags.push({
        control: {
          axis: "tool",
          closing: false,
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: toolMatch[1] ?? "",
          args: toolMatch[2]?.trim() ?? null,
        },
        end: index + toolMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += toolMatch[0].length;
      continue;
    }
    MODE_TAG.lastIndex = index;
    const gateMatch = MODE_TAG.exec(line);
    if (gateMatch) {
      tags.push({
        control: { axis: "gate", closing: false, matchMode: "exact", neutral: false, pattern: null, value: gateMatch[0] },
        end: index + gateMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += gateMatch[0].length;
      continue;
    }
    PROOF_OPEN_TAG.lastIndex = index;
    PROOF_CLOSE_TAG.lastIndex = index;
    const proofMatch = PROOF_OPEN_TAG.exec(line) ?? PROOF_CLOSE_TAG.exec(line);
    if (proofMatch) {
      tags.push({
        control: {
          axis: "proof",
          closing: proofMatch[1] === undefined,
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: proofMatch[1] ?? "",
        },
        end: index + proofMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += proofMatch[0].length;
      continue;
    }
    DOCS_OPEN_TAG.lastIndex = index;
    DOCS_CLOSE_TAG.lastIndex = index;
    const docsMatch = DOCS_OPEN_TAG.exec(line) ?? DOCS_CLOSE_TAG.exec(line);
    if (docsMatch) {
      tags.push({
        control: {
          axis: "docs",
          closing: docsMatch[1] === undefined,
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: docsMatch[1] ?? "",
        },
        end: index + docsMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += docsMatch[0].length;
      continue;
    }
    IF_OPEN_TAG.lastIndex = index;
    IF_CLOSE_TAG.lastIndex = index;
    const ifMatch = IF_OPEN_TAG.exec(line) ?? IF_CLOSE_TAG.exec(line);
    if (ifMatch) {
      tags.push({
        control: {
          axis: "if",
          closing: ifMatch[1] === undefined,
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: ifMatch[1] ?? "",
          ...ifMatch[1] === undefined ? {} : { check: parseInstructionCheck(ifMatch[1]) },
        },
        end: index + ifMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += ifMatch[0].length;
      continue;
    }
    WRAPPER_TAG.lastIndex = index;
    const wrapperMatch = WRAPPER_TAG.exec(line);
    if (wrapperMatch) {
      tags.push({
        control: {
          axis: "wrapper",
          closing: Boolean(wrapperMatch[1]),
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: "",
        },
        end: index + wrapperMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += wrapperMatch[0].length;
      continue;
    }
    ELSE_TAG.lastIndex = index;
    const elseMatch = ELSE_TAG.exec(line);
    if (elseMatch) {
      tags.push({
        control: {
          axis: "else",
          closing: Boolean(elseMatch[1]),
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: "else",
        },
        end: index + elseMatch[0].length,
        line: lineIndex,
        start: index,
      });
      index += elseMatch[0].length;
      continue;
    }
    MODEL_NAME_CLOSE_TAG.lastIndex = index;
    const modelNameClose = MODEL_NAME_CLOSE_TAG.exec(line);
    if (modelNameClose) {
      // Closing tags never carry attributes, so the bare `</model>` name closes `<model matches="...">`.
      tags.push({
        control: {
          axis: "model",
          closing: true,
          matchMode: "regex",
          neutral: false,
          pattern: null,
          value: "",
        },
        end: index + modelNameClose[0].length,
        line: lineIndex,
        start: index,
      });
      index += modelNameClose[0].length;
      continue;
    }
    MODEL_ATTR_CLOSE_TAG.lastIndex = index;
    const modelAttrClose = MODEL_ATTR_CLOSE_TAG.exec(line);
    if (modelAttrClose) {
      // Closing tags cannot carry attributes. Keeping the junk as the value fails model validation,
      // so the malformed recovery strips the tag and warns instead of pairing it.
      tags.push({
        control: {
          axis: "model",
          closing: true,
          matchMode: "exact",
          neutral: false,
          pattern: null,
          value: modelAttrClose[1] ?? "",
        },
        end: index + modelAttrClose[0].length,
        line: lineIndex,
        start: index,
      });
      index += modelAttrClose[0].length;
      continue;
    }
    MODEL_MATCHES_TAG.lastIndex = index;
    SELECTOR_TAG.lastIndex = index;
    const regexMatch = MODEL_MATCHES_TAG.exec(line);
    const match = regexMatch ?? SELECTOR_TAG.exec(line);
    if (match) {
      tags.push({
        control: {
          axis: regexMatch ? "model" : match[2] as SelectorAxis,
          closing: regexMatch ? false : Boolean(match[1]),
          matchMode: regexMatch ? "regex" : "exact",
          neutral: false,
          pattern: null,
          value: regexMatch ? regexMatch[1] ?? "" : match[3]?.trim() ?? "",
        },
        end: index + match[0].length,
        line: lineIndex,
        start: index,
      });
      index += match[0].length;
      continue;
    }
    if (SELECTOR_LOOKALIKE.test(line.slice(index))) {
      onMalformed(index);
      const end = line.indexOf(">", index);
      index = end < 0 ? line.length : end + 1;
      continue;
    }
    index += 1;
  }
  return tags;
}

export function stripWorkbenchInstructionHtmlComments(value: string) {
  const lines = value.split("\n");
  let fence: Fence | null = null;
  let output = "";
  let pendingComment: string | null = null;

  const appendPlainText = (fragment: string) => {
    let remaining = fragment;
    while (remaining) {
      const openingIndex = remaining.indexOf("<!--");
      if (openingIndex < 0) {
        output += remaining;
        return;
      }

      output += remaining.slice(0, openingIndex);
      const closingIndex = remaining.indexOf("-->", openingIndex + 4);
      if (closingIndex < 0) {
        pendingComment = remaining.slice(openingIndex);
        return;
      }

      const comment = remaining.slice(openingIndex, closingIndex + 3);
      output += comment.replace(/[^\n]/gu, "");
      remaining = remaining.slice(closingIndex + 3);
    }
  };

  lines.forEach((line, lineIndex) => {
    const fragment = `${lineIndex > 0 ? "\n" : ""}${line}`;
    if (fence) {
      output += fragment;
      if (closesMarkdownFence(line, fence)) fence = null;
      return;
    }

    if (pendingComment !== null) {
      pendingComment += fragment;
      const closingIndex = pendingComment.indexOf("-->");
      if (closingIndex < 0) return;

      const comment = pendingComment.slice(0, closingIndex + 3);
      const remainder = pendingComment.slice(closingIndex + 3);
      output += comment.replace(/[^\n]/gu, "");
      pendingComment = null;
      appendPlainText(remainder);
      return;
    }

    const openedFence = readMarkdownFence(line);
    if (openedFence) {
      output += fragment;
      fence = openedFence;
      return;
    }

    appendPlainText(fragment);
  });

  return output + (pendingComment ?? "");
}

function isKnownValue(axis: SelectorAxis, value: string) {
  // Docs tool ids are syntax-checked by their tag; whether one resolves is visibility, not validity.
  if (axis === "wrapper" || axis === "else" || axis === "docs" || axis === "proof" || axis === "if") return true;
  if (axis === "tool" || axis === "available" || axis === "setting") return false;
  if (axis === "role") return value === "agent" || value === "voice-to-text";
  if (axis === "harness") return ProviderKeySchema.safeParse(value).success;
  if (axis === "model") return MODEL_VALUE.test(value);
  if (axis === "shell") return value === "pwsh" || value === "bash";
  return WORKSPACE_FACTS.has(value);
}

function docsTools(control: SelectorControl) {
  return control.value.split(" ");
}

function matches(control: SelectorControl, context: WorkbenchInstructionFilterContext) {
  if (control.axis === "wrapper" || control.axis === "tool" || control.axis === "proof") return true;
  if (control.axis === "else") return control.elseIncluded ?? true;
  if (control.axis === "role") return control.value === (context.role ?? "agent");
  if (control.axis === "harness") return control.value === context.harness;
  if (control.axis === "model") {
    if (context.model === null) return false;
    return control.matchMode === "regex"
      ? control.pattern?.test(context.model) ?? false
      : control.value === context.model;
  }
  if (control.axis === "shell") return control.value === context.shell;
  if (control.axis === "docs") return docsTools(control).some(id => context.servesTool?.(id) ?? false);
  if (control.axis === "if") return control.check ? evaluateInstructionCheck(control.check, context.slots ?? {}) : false;
  if (control.axis === "available" || control.axis === "setting") return false;
  return context.facts.workspace.has(control.value as WorkbenchInstructionWorkspaceFact);
}

function sanitizeWarningSource(source: string) {
  // dxlint-ignore es-no-control-regex -- sanitizer keeps tab and newline
  return source.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "?");
}

function windowWarningSource(source: string, column: number, length: number) {
  const sanitized = sanitizeWarningSource(source);
  const windowStart = column > MAX_WARNING_SOURCE_LENGTH - 40 ? column - 40 : 0;
  const prefix = windowStart > 0 ? "..." : "";
  const displayedSource = `${prefix}${sanitized.slice(
    windowStart,
    windowStart + MAX_WARNING_SOURCE_LENGTH - prefix.length,
  )}`;
  const displayedColumn = prefix.length + column - windowStart + 1;
  return {
    column: displayedColumn,
    length: Math.min(
      Math.max(1, length),
      MAX_WARNING_POINTER_LENGTH,
      Math.max(1, displayedSource.length - displayedColumn + 1),
    ),
    source: displayedSource,
  };
}

function locateInstructionSources(value: string, sections: readonly RenderedInstructionContent[] | undefined) {
  if (!sections?.length) return [];
  const located: LocatedInstructionSourceSpan[] = [];
  let searchStart = 0;
  for (const section of sections) {
    if (!section.content) continue;
    const sectionStart = value.indexOf(section.content, searchStart);
    if (sectionStart < 0) continue;
    located.push(...section.sources.map((source) => ({
      ...source,
      generatedStart: sectionStart + source.outputStart,
    })));
    searchStart = sectionStart + section.content.length;
  }
  return located;
}

function resolveWarningLocation(
  context: WorkbenchInstructionFilterContext,
  locatedSources: readonly LocatedInstructionSourceSpan[],
  generatedLine: number,
  generatedLineStart: number,
  column: number,
  length: number,
  source: string,
) {
  const generatedOffset = generatedLineStart + column;
  const located = locatedSources.find((candidate) => (
    candidate.generatedStart <= generatedOffset
    && candidate.generatedStart + candidate.outputEnd - candidate.outputStart > generatedOffset
  ));
  if (!located) {
    return {
      ...windowWarningSource(source, column, length),
      line: generatedLine + 1,
      path: sanitizeWarningSource(context.field).slice(0, MAX_WARNING_PATH_LENGTH),
    };
  }

  const sourceOffset = located.sourceStart + generatedOffset - located.generatedStart;
  const sourceLineStart = located.sourceContent.lastIndexOf("\n", sourceOffset - 1) + 1;
  const sourceLineEnd = located.sourceContent.indexOf("\n", sourceOffset);
  const sourceLine = located.sourceContent.slice(
    sourceLineStart,
    sourceLineEnd < 0 ? located.sourceContent.length : sourceLineEnd,
  );
  return {
    ...windowWarningSource(sourceLine, sourceOffset - sourceLineStart, length),
    line: located.sourceContent.slice(0, sourceLineStart).split("\n").length,
    path: sanitizeWarningSource(located.absolutePath).slice(0, MAX_WARNING_PATH_LENGTH),
  };
}

function warningMessage(
  recovery: WorkbenchInstructionFilterWarning["recovery"],
  axis?: SelectorAxis,
  value?: string,
) {
  if (recovery === "fenced") return "Instruction wrapper cannot contain a fenced code block";
  if (recovery === "malformed" && axis === "workspace" && value) {
    return `Unknown workspace selector ${sanitizeWarningSource(value).slice(0, MAX_WARNING_VALUE_LENGTH)}`;
  }
  if (recovery === "malformed" && axis === "tool") return "Unknown Workbench tool id";
  if (recovery === "malformed" && (axis === "available" || axis === "setting")) return "Retired selector: use <docs tools=\"…\"> or <workspace:…>";
  if (recovery === "malformed" && axis === "else") return "Instruction else must sit directly inside <>";
  if (recovery === "malformed") return "Malformed instruction selector";
  if (recovery === "unclosed") return "Instruction selector is not closed";
  if (recovery === "unmatched") return "Instruction selector has no matching opener";
  return "Instruction selectors cross";
}

function formatWarningPath(value: string) {
  const normalizedPath = value.replaceAll("\\", "/");
  const normalizedHome = os.homedir().replaceAll("\\", "/").replace(/\/+$/u, "");
  const comparablePath = process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
  const comparableHome = process.platform === "win32" ? normalizedHome.toLowerCase() : normalizedHome;
  if (comparablePath === comparableHome) return "~";
  return comparablePath.startsWith(`${comparableHome}/`)
    ? `~${normalizedPath.slice(normalizedHome.length)}`
    : normalizedPath;
}

function warn(
  context: WorkbenchInstructionFilterContext,
  locatedSources: readonly LocatedInstructionSourceSpan[],
  line: number,
  lineStart: number,
  recovery: WorkbenchInstructionFilterWarning["recovery"],
  source: string,
  detail: { axis?: SelectorAxis; column?: number; length?: number; message?: string; value?: string } = {},
) {
  const column = detail.column ?? source.search(/\S/u);
  const location = resolveWarningLocation(
    context,
    locatedSources,
    line,
    lineStart,
    Math.max(0, column),
    detail.length ?? Math.max(1, source.trim().length),
    source,
  );
  context.onWarning({
    ...location,
    field: context.field,
    message: detail.message ?? warningMessage(recovery, detail.axis, detail.value),
    recovery,
  });
}

function readModeTag(tag: string): WorkflowMode | null {
  MODE_TAG.lastIndex = 0;
  const match = MODE_TAG.exec(tag);
  if (!match) return null;
  const words = (value: string | undefined) => value?.split(" ") ?? [];
  const icon = ModeIconSchema.safeParse(match[2]);
  const after = ModeAfterSchema.safeParse(match[7]);
  return {
    name: match[1]!,
    icon: icon.success ? icon.data : null,
    color: match[3] ?? null,
    proofs: words(match[4]),
    resetOn: words(match[5]),
    from: words(match[6]),
    after: after.success ? after.data : null,
    status: match[8] === "completed" ? "completed" : null,
    asks: match[9] ?? null,
    deny: words(match[10]),
  };
}

function joinWords(words: readonly string[], conjunction: string) {
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} ${conjunction} ${words.at(-1)}` : words[0] ?? "";
}

function describeDenial(token: string) {
  if (token === "edit") return "every file edit";
  if (token === "edit:claims") return "edits to Git-visible files";
  if (token === "read") return "reading files with native tools";
  return `\`${token}\``;
}

/** The sentence an agent reads for a `<mode>` declaration; an attribute-free declaration lifts every rule. */
function describeMode(mode: WorkflowMode) {
  const rules = [
    mode.proofs.length
      ? `entering it requires the ${joinWords(mode.proofs, "and")} checklist${mode.proofs.length > 1 ? "s" : ""}`
        + (mode.resetOn.length ? `, filed since you last entered ${joinWords(mode.resetOn, "or")}` : "")
      : "",
    mode.from.length ? `it is entered only from ${joinWords(mode.from, "or")}` : "",
    mode.after ? `it is entered only after ${MODE_AFTER[mode.after].label} sent since you entered the current mode` : "",
    mode.status ? `it is entered together with status ${mode.status}, which needs it` : "",
    mode.asks ? `each questionnaire asked in it requires the ${mode.asks} checklist, filed since your previous questionnaire` : "",
    mode.deny.length ? `it denies ${joinWords(mode.deny.map(describeDenial), "and")}` : "",
  ].filter(Boolean);
  return rules.length ? `${mode.name} mode: ${rules.join("; ")}.` : `${mode.name} mode has no entry rules or denials.`;
}

/** Fenced or commented tags are examples, not modes; malformed tags are left to the payload filter's warnings. */
export function collectWorkbenchInstructionModes(value: string): WorkflowMode[] {
  const modes: WorkflowMode[] = [];
  let fence: Fence | null = null;
  for (const line of stripWorkbenchInstructionHtmlComments(value.replace(/\r\n?/gu, "\n")).split("\n")) {
    if (fence) { if (closesMarkdownFence(line, fence)) fence = null; continue; }
    fence = readMarkdownFence(line);
    if (fence) continue;
    const mode = readModeTag(line.trim());
    if (mode) modes.push(mode);
  }
  return modes;
}

/** Malformed tags and items are left to the payload filter's warnings; this read only keeps well-formed items. */
export function collectWorkbenchInstructionProofOfWork(value: string): ProofOfWorkChecklist[] {
  const checklists: ProofOfWorkChecklist[] = [];
  let open: ProofOfWorkChecklist | null = null;
  let fence: Fence | null = null;
  for (const line of stripWorkbenchInstructionHtmlComments(value.replace(/\r\n?/gu, "\n")).split("\n")) {
    if (fence) { if (closesMarkdownFence(line, fence)) fence = null; continue; }
    fence = readMarkdownFence(line);
    if (fence) continue;
    const trimmed = line.trim();
    PROOF_OPEN_TAG.lastIndex = 0;
    const opened = PROOF_OPEN_TAG.exec(trimmed);
    if (opened && !open) {
      open = { id: opened[1]!, hidden: Boolean(opened[2]), items: [] };
      continue;
    }
    PROOF_CLOSE_TAG.lastIndex = 0;
    if (open && PROOF_CLOSE_TAG.test(trimmed)) {
      checklists.push(open);
      open = null;
      continue;
    }
    const item = open ? PROOF_ITEM.exec(line) : null;
    if (open && item?.[3] === open.id) open.items.push({ id: item[2]!, label: item[1]! });
  }
  return checklists;
}

export function formatWorkbenchInstructionFilterWarning(warning: WorkbenchInstructionFilterWarning) {
  const lineLabel = String(warning.line);
  const pointerIndent = " ".repeat(lineLabel.length + warning.column);
  const pointer = "^".repeat(Math.max(1, warning.length));
  return [
    `${ANSI_RED}INSTR ${formatWarningPath(warning.path)}:${warning.line} ${warning.recovery}: ${warning.message}${ANSI_RESET}`,
    `${ANSI_RED}INSTR${ANSI_RESET} ${ANSI_YELLOW}${lineLabel}${ANSI_RESET} ${warning.source}`,
    `${ANSI_RED}INSTR ${pointerIndent}${pointer}${ANSI_RESET}`,
  ].join("\n");
}

export function filterWorkbenchInstructionContent(value: string | null | undefined, context: WorkbenchInstructionFilterContext) {
  if (!value) return null;
  const normalizedValue = value.replace(/\r\n?/gu, "\n");
  const lines = stripWorkbenchInstructionHtmlComments(normalizedValue).split("\n");
  const sourceLines = normalizedValue.split("\n");
  const lineStarts: number[] = [];
  let nextLineStart = 0;
  sourceLines.forEach((line) => {
    lineStarts.push(nextLineStart);
    nextLineStart += line.length + 1;
  });
  const locatedSources = locateInstructionSources(normalizedValue, context.sourceSections);
  const tagsByLine = new Map<number, SelectorTag[]>();
  const openTags: SelectorTag[] = [];
  let fence: Fence | null = null;

  lines.forEach((line, lineIndex) => {
    if (fence) { if (closesMarkdownFence(line, fence)) fence = null; return; }
    const openedFence = readMarkdownFence(line);
    if (openedFence) {
      fence = openedFence;
      // A wrapper-level fence would be collapsed into one line, so neutralise the wrappers instead.
      const firstWrapper = openTags.findIndex((tag) => tag.control.axis === "wrapper");
      const wrappers = firstWrapper < 0 ? [] : openTags.slice(firstWrapper);
      if (wrappers.every((tag) => tag.control.axis === "wrapper")) {
        wrappers.forEach((tag) => {
          tag.control.neutral = true;
          const wrapperSource = lines[tag.line] ?? "";
          warn(context, locatedSources, tag.line, lineStarts[tag.line] ?? 0, "fenced", wrapperSource, {
            axis: "wrapper",
            column: tag.start,
            length: Math.max(1, tag.end - tag.start),
          });
        });
      }
      return;
    }
    const tags = scanSelectorTags(line, lineIndex, (column) => {
      warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "malformed", line, { column });
    });
    if (tags.length) tagsByLine.set(lineIndex, tags);
    const checklist = openTags.find(opened => opened.control.axis === "proof" && !opened.control.neutral)?.control;
    if (checklist && line.startsWith("- ") && PROOF_ITEM.exec(line)?.[3] !== checklist.value) {
      warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "malformed", line, {
        column: 0,
        message: `Proof-of-work items must read \`- [ ] **Label [${checklist.value}.item]:**\``,
      });
    }
    tags.forEach((tag) => {
      const { control } = tag;
      if (control.axis === "gate") return;
      if (control.axis === "tool" && !openTags.every(opened => opened.control.neutral || matches(opened.control, context))) return;
      const valueColumn = control.value
        ? tag.start + line.slice(tag.start, tag.end).indexOf(control.value)
        : tag.start + Math.max(0, line.slice(tag.start, tag.end).indexOf(":") + 1);
      const detail = {
        axis: control.axis,
        column: valueColumn,
        length: Math.max(1, control.value.length),
        value: control.value,
      };
      let valid = control.axis === "tool"
        ? Boolean(context.resolveTool?.(control.value, control.args ?? null)) && (!control.args || isJsonObjectText(control.args))
        : control.axis === "if" && !control.closing
        ? Boolean(control.check)
        : control.matchMode === "regex"
        ? control.value.length <= MAX_MODEL_REGEX_LENGTH
        : isKnownValue(control.axis, control.value);
      if (valid && control.matchMode === "regex") {
        try { control.pattern = new RegExp(control.value, "u"); }
        catch { valid = false; }
      }
      if (!valid) {
        control.neutral = true;
        warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "malformed", line, detail);
        return;
      }
      if (control.axis === "tool") return;
      if (!control.closing && control.axis !== "wrapper"
        && openTags.some(opened => opened.control.axis === "proof" && !opened.control.neutral)) {
        // Coverage feedback reads checklists without selectors, so every item must reach every caller.
        control.neutral = true;
        warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "malformed", line, {
          ...detail,
          column: tag.start,
          length: tag.end - tag.start,
          message: control.axis === "proof" ? "Proof-of-work checklists cannot nest" : "Selectors cannot sit inside a proof-of-work checklist",
        });
      }
      if (!control.closing && control.axis !== "wrapper") {
        // Branches are decided in source order: `<else>` sees only the selectors directly inside its `<>` before it.
        const parent = openTags.at(-1)?.control;
        const direct = parent?.axis === "wrapper" && !parent.neutral ? parent : null;
        if (control.axis === "else") {
          if (direct) control.elseIncluded = !direct.matched;
          else {
            control.neutral = true;
            warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "malformed", line, {
              ...detail, column: tag.start, length: tag.end - tag.start,
            });
          }
        } else if (direct && matches(control, context)
          && openTags.every((opened) => opened.control.neutral || matches(opened.control, context))) {
          direct.matched = true;
        }
      }
      if (!control.closing) { openTags.push(tag); return; }
      const matchingStackIndex = findLastMatchingIndex(openTags, (opened) => pairsWithCloser(opened.control, control));
      if (matchingStackIndex < 0) {
        control.neutral = true;
        warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "unmatched", line, detail);
        return;
      }
      if (matchingStackIndex !== openTags.length - 1) {
        control.neutral = true;
        openTags.slice(matchingStackIndex).forEach((opened) => { opened.control.neutral = true; });
        warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "crossed", line, detail);
      }
      openTags.splice(matchingStackIndex, 1);
    });
  });
  openTags.forEach((tag) => {
    const { control } = tag;
    control.neutral = true;
    const lineIndex = tag.line;
    const source = lines[lineIndex] ?? "";
    const valueColumn = control.value
      ? tag.start + source.slice(tag.start, tag.end).indexOf(control.value)
      : tag.start + Math.max(0, source.slice(tag.start, tag.end).indexOf(":") + 1);
    warn(context, locatedSources, lineIndex, lineStarts[lineIndex] ?? 0, "unclosed", source, {
      axis: control.axis,
      column: valueColumn,
      length: Math.max(1, control.value.length),
      value: control.value,
    });
  });

  const output: string[] = [];
  const active: SelectorControl[] = [];
  const included = () => active.every((opened) => opened.neutral || matches(opened, context));
  // An open inline wrapper buffers its region into one rendered line. Segments split wrapper-level
  // text (whitespace collapses) from nested selector interiors (byte-preserved).
  // Selectors already open around the wrapper (such as a whole-file role block) do not make its text verbatim.
  let inline: {
    baseDepth: number; beforeWs: string; depth: number; segments: Array<{ text: string; verbatim: boolean }>;
  } | null = null;
  let rendered = "";
  let flushed = false;
  const emit = (text: string) => {
    if (!inline) { rendered += text; return; }
    const verbatim = active.length > inline.baseDepth;
    const last = inline.segments[inline.segments.length - 1];
    if (last && last.verbatim === verbatim) last.text += text;
    else inline.segments.push({ text, verbatim });
  };
  const flushInline = (afterWs: string) => {
    const state = inline!;
    inline = null;
    let middle = "";
    state.segments.forEach((segment, index) => {
      if (segment.verbatim) { middle += segment.text; return; }
      let collapsed = segment.text.replace(/\s+/gu, " ");
      if (index === 0 && !state.beforeWs) collapsed = collapsed.trimStart();
      if (index === state.segments.length - 1 && !afterWs) collapsed = collapsed.trimEnd();
      middle += collapsed;
    });
    rendered += middle;
    flushed = true;
  };
  // A rendered line belongs to the innermost docs region open at its start, or the last one it opens.
  let lineDocs: SelectorControl | null = null;
  const push = (text: string) => {
    output.push(text);
    if (lineDocs && context.onDocsLine) context.onDocsLine(docsTools(lineDocs), text);
  };
  fence = null;
  lines.forEach((line, lineIndex) => {
    flushed = false;
    lineDocs = active[findLastMatchingIndex(active, (control) => control.axis === "docs" && !control.neutral)] ?? null;
    if (fence) {
      if (fence.include !== false) {
        if (inline) { emit(line); emit("\n"); }
        else push(line);
      }
      if (closesMarkdownFence(line, fence)) fence = null;
      return;
    }
    const openedFence = readMarkdownFence(line);
    if (openedFence) {
      const include = included();
      if (include) {
        if (inline) { emit(line); emit("\n"); }
        else push(line);
      }
      fence = { ...openedFence, include };
      return;
    }
    const tags = tagsByLine.get(lineIndex);
    if (!tags?.length) {
      if (inline) { if (included()) { emit(line); emit("\n"); } return; }
      if (included()) push(line);
      return;
    }
    const lineTagOnly = tags.length === 1
      && !line.slice(0, tags[0]!.start).trim()
      && !line.slice(tags[0]!.end).trim();
    let cursor = 0;
    for (const tag of tags) {
      if (included()) emit(line.slice(cursor, tag.start));
      const { control } = tag;
      if (control.axis === "wrapper") {
        if (!control.closing) {
          if (inline) inline.depth += 1;
          else if (!control.neutral && included()) {
            const beforeWs = /(\s*)$/u.exec(rendered)?.[1] ?? "";
            rendered = rendered.slice(0, rendered.length - beforeWs.length);
            inline = { baseDepth: active.length, beforeWs, depth: 1, segments: [] };
            emit(beforeWs);
          }
          cursor = tag.end;
          continue;
        }
        if (!inline) { cursor = tag.end; continue; }
        inline.depth -= 1;
        if (inline.depth > 0) { cursor = tag.end; continue; }
        const afterWs = /^\s*/u.exec(line.slice(tag.end))?.[0] ?? "";
        cursor = tag.end + afterWs.length;
        emit(afterWs);
        flushInline(afterWs);
        continue;
      }
      if (control.axis === "tool") {
        if (included()) emit(control.neutral ? line.slice(tag.start, tag.end) : context.resolveTool!(control.value, control.args ?? null)!);
        cursor = tag.end;
        continue;
      }
      if (control.axis === "gate") {
        if (included()) { emit(describeMode(readModeTag(control.value)!)); flushed = true; }
        cursor = tag.end;
        continue;
      }
      if (!control.closing && control.value) {
        active.push(control);
        if (control.axis === "docs" && !control.neutral) lineDocs = control;
      } else if (control.closing) {
        const index = findLastMatchingIndex(active, (opened) => pairsWithCloser(opened, control));
        if (index >= 0) active.splice(index, 1);
      }
      cursor = tag.end;
    }
    if (included()) emit(line.slice(cursor));
    if (inline) { if (included()) emit("\n"); return; }
    if (rendered && !(lineTagOnly && !flushed)) push(rendered);
    rendered = "";
  });
  return output.join("\n");
}
