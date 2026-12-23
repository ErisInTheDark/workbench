/*
 * Exports:
 * - ThreadTextBlock: render wrapped plain thread text with optional monospace styling.
 * - ThreadCommandStageParts: one summary stage's display parts (text, code, paths, threads, inline skill components) in a row.
 * - ThreadApprovalGlyph: shield marking a tool's approval request or outcome, naming the personal agent that decided it for the user.
 * - ThreadExpensiveGlyph: weight marking a wb shell command that queues for a machine-wide expensive slot.
 * - ThreadCommandSummary: render the compact command summary label used in thread turns, led by any approval, expensive and background-shell glyphs; `line` fits one step-row line.
 */
"use client";

import type { ReactNode } from "react";
import { getInlineMentionMarkClassName } from "../../../workbench/thread/inline-mention-styles";
import type {
  ThreadCommandDisplayPart,
  ThreadCommandSummaryDisplay,
} from "../../../workbench/thread/thread-command-matchers";

import type { ThreadItemApprovalState } from "../../../workbench/thread/thread-item-approvals";
import ProjectFilePath from "../ProjectFilePath";
import { useProject } from "../use-projects";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import { ArrowRightIcon, HourglassIcon, ShieldCheckIcon, ShieldCogCornerIcon, ShieldMinusIcon, ShieldQuestionIcon, WeightIcon } from "../workbench-icons";
import StateTooltip from "../../ui/StateTooltip";
import { tooltip } from "../../ui/tooltip-attributes";
import ThreadInlineCode from "./ThreadInlineCode";
import { useThreadSkillInlineParts } from "./ThreadSkillInlineParts";
import ThreadSummaryText from "./ThreadSummaryText";

const THREAD_SKILL_MENTION_CLASS = `
${getInlineMentionMarkClassName("skill")}
rounded-[0.35rem] px-[0.34em] py-[0.08em]
font-mono text-[0.94em]
`;

type RegexPatternTokenKind = "escape" | "group" | "literal" | "operator";

interface RegexPatternToken {
  kind: RegexPatternTokenKind;
  text: string;
}

const REGEX_TOKEN_CLASS_NAMES: Record<RegexPatternTokenKind, string> = {
  escape: "text-fg/muted",
  group: "text-[color:color-mix(in_srgb,var(--accent)_30%,var(--text)_70%)]",
  literal: "text-text",
  operator: "text-fg/muted",
};

function tokenizeRegexPattern(pattern: string) {
  const tokens: RegexPatternToken[] = [];
  let inCharacterClass = false;
  const append = (kind: RegexPatternTokenKind, text: string) => {
    if (!text) return;
    const previous = tokens.at(-1);
    if (previous?.kind === kind) previous.text += text;
    else tokens.push({ kind, text });
  };

  for (let index = 0; index < pattern.length;) {
    const character = pattern[index];
    if (character === "\\") {
      append("escape", character);
      if (index + 1 < pattern.length) append("literal", pattern[index + 1] ?? "");
      index += Math.min(2, pattern.length - index);
      continue;
    }
    if (inCharacterClass) {
      if (character === "]") {
        append("operator", character);
        inCharacterClass = false;
      } else if (character === "-" || character === "^") {
        append("operator", character);
      } else {
        append("literal", character);
      }
      index += 1;
      continue;
    }
    if (character === "[") {
      append("operator", character);
      inCharacterClass = true;
      index += 1;
      continue;
    }
    if (character === "(" || character === ")") {
      append("group", character);
      index += 1;
      continue;
    }
    if (character === "{") {
      const quantifier = /^\{\d+(?:,\d*)?\}/u.exec(pattern.slice(index))?.[0];
      if (quantifier) {
        append("operator", quantifier);
        index += quantifier.length;
        continue;
      }
    }
    if ("|^$.*+?".includes(character)) {
      append("operator", character);
      index += 1;
      continue;
    }
    append("literal", character);
    index += 1;
  }
  return tokens;
}

function ThreadCommandPattern({ pattern, syntax }: { pattern: string; syntax: "literal" | "regex" }) {
  const tokens = syntax === "regex" ? tokenizeRegexPattern(pattern) : [{ kind: "literal" as const, text: pattern }];
  return (
    <span className="contents" data-thread-command-pattern={syntax}>
      <ThreadInlineCode
        className="inline-block shrink-1 min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap align-bottom text-text [font-variant-ligatures:none]"
        fullText={pattern}
      >
        {tokens.map((token, index) => (
          <span
            className={REGEX_TOKEN_CLASS_NAMES[token.kind]}
            data-thread-pattern-token={token.kind}
            key={`${token.kind}:${index}`}
          >
            {token.text}
          </span>
        ))}
      </ThreadInlineCode>
    </span>
  );
}

export function ThreadTextBlock ({
  children,
  monospace = false,
}: {
  children: ReactNode;
  monospace?: boolean;
}) {
  return (
    <div className={`whitespace-pre-wrap break-words ${monospace ? "font-mono text-[0.78em] leading-[1.6]" : ""}`}>
      {children}
    </div>
  );
}

function splitCommandSummaryStages (parts: ThreadCommandDisplayPart[]) {
  const stages: ThreadCommandDisplayPart[][] = [[]];

  for (const part of parts) {
    if (part.type === "separator") {
      if (stages[stages.length - 1]?.length) {
        stages.push([]);
      }
      continue;
    }

    stages[stages.length - 1]?.push(part);
  }

  return stages.filter((stage) => stage.length);
}

export function ThreadCommandStageParts ({
  danger = false,
  parts,
  plainCode = false,
}: {
  danger?: boolean;
  parts: readonly ThreadCommandDisplayPart[];
  /** Code reads as plain monospace text instead of a chip, as an unmatched command's own text does. */
  plainCode?: boolean;
}) {
  const drawSkillComponent = useThreadSkillInlineParts();
  const project = useProject.contextual();
  return (
    <>
      {parts.map((part, index) => (
        part.type === "separator" ? null : part.type === "skillComponent" ? (
          <span key={`skill-component:${part.component}:${index}`} className="contents">
            {drawSkillComponent(part, <ThreadSummaryText text={part.text} />)}
          </span>
        ) : part.type === "skill" ? (
          <span
            key={`skill:${part.path}:${index}`}
            className={THREAD_SKILL_MENTION_CLASS}
            {...tooltip(project?.skill(part.path)?.description.trim() || part.path)}
          >
            /{part.name}
          </span>
        ) : part.type === "path" ? (
          <ProjectFilePath
            key={`path:${part.path}:${part.lineNumber ?? ""}:${part.columnNumber ?? ""}:${index}`}
            className="max-w-full shrink min-w-0 align-baseline"
            columnNumber={part.columnNumber ?? null}
            label={part.label}
            lineNumber={part.lineNumber ?? null}
            path={part.path}
          />
        ) : part.type === "pattern" ? (
          <ThreadCommandPattern key={`pattern:${part.pattern}:${index}`} pattern={part.pattern} syntax={part.syntax} />
        ) : part.type === "thread" ? (
          <WorkbenchThreadButton
            key={`thread:${part.threadId}:${index}`}
            fallback={<ThreadInlineCode>{part.threadId}</ThreadInlineCode>}
            threadId={part.threadId}
          />
        ) : (
          <span key={`text:${index}`} className="contents">
            {part.variant === "code" && plainCode ? (
              <span className={`min-w-0 truncate font-mono text-[0.92em] ${danger ? "text-danger" : "text-text"}`} {...tooltip(part.text, { whenClipped: true })}>{part.text}</span>
            ) : part.variant === "code" ? (
              <ThreadInlineCode
                className={part.clamp ? "inline-block shrink-1 min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap align-bottom" : ""}
                fullText={part.clamp ? part.text : undefined}
              >
                {part.text}
              </ThreadInlineCode>
            ) : part.variant === "primary" ? (
              <span className="font-medium whitespace-nowrap text-text">
                {part.text}
              </span>
            ) : (
              <ThreadSummaryText text={part.text} />
            )}
          </span>
        )
      ))}
    </>
  );
}

interface SummaryGlyph { Icon: typeof ShieldCheckIcon; label: string; detail?: string }

const APPROVAL_GLYPHS: Record<ThreadItemApprovalState["kind"], SummaryGlyph> = {
  pending: { Icon: ShieldQuestionIcon, label: "Requesting approval" },
  approved: { Icon: ShieldCheckIcon, label: "Approved" },
  autoApproved: { Icon: ShieldCogCornerIcon, label: "Auto-approved", detail: "By a saved preference" },
  denied: { Icon: ShieldMinusIcon, label: "Denied" },
};

function ThreadSummaryGlyph ({ Icon, label, detail }: SummaryGlyph) {
  return (
    <span className="inline-flex shrink-0 items-center text-fg/muted" role="img" aria-label={detail ? `${label}: ${detail}` : label}
      {...tooltip(<StateTooltip states={[{ icon: <Icon className="text-fg/muted" size={14} />, label, detail }]} />)}>
      <Icon size={16} />
    </span>
  );
}

/** A personal agent's decision keeps its glyph and names the agent in the tooltip. */
export function ThreadApprovalGlyph ({ state }: { state: ThreadItemApprovalState }) {
  const glyph = APPROVAL_GLYPHS[state.kind];
  return <ThreadSummaryGlyph {...glyph} {...state.delegate ? { detail: `Via ${state.delegate.title || "a personal agent"}` } : {}} />;
}

export function ThreadExpensiveGlyph () {
  return <ThreadSummaryGlyph Icon={WeightIcon} label="Expensive" detail="Queued for a machine-wide slot" />;
}

function ThreadWaitsGlyph () {
  return <ThreadSummaryGlyph Icon={HourglassIcon} label="Waits" detail="Yields or waits for a background shell" />;
}

/** `line` fits the summary on one clipped step-row line: no shell label, and an unmatched command reads as its own text. */
export function ThreadCommandSummary ({
  approval = null,
  danger = false,
  display,
  expensive = false,
  line = false,
  waits = false,
}: {
  approval?: ThreadItemApprovalState | null;
  /** The command failed: an unmatched command's own text reads red, standing in for a failure label. */
  danger?: boolean;
  display: ThreadCommandSummaryDisplay;
  expensive?: boolean;
  line?: boolean;
  /** A shell that yields to the background, or a wait that collects one. */
  waits?: boolean;
}) {
  const stages = splitCommandSummaryStages(display.summaryParts);
  const plainCode = line && display.summaryKind === "raw";
  const wrap = line ? "flex-nowrap overflow-hidden" : "flex-wrap";
  // Unwrappable stage text spills into its neighbours once a stage shrinks, so one line keeps earlier stages whole and cuts at its end.
  const stageFit = (index: number) => !line ? "min-w-0"
    : index === stages.length - 1 ? "min-w-0 overflow-hidden" : "shrink-0";

  return (
    <span
      className={`
        inline-flex min-w-0 items-center gap-x-[0.45rem] gap-y-[0.3rem] align-bottom
        ${line ? "max-w-full" : "max-w-[calc(100%-0.6rem)]"} ${wrap}
      `}
    >
      {approval ? <ThreadApprovalGlyph state={approval} /> : null}
      {expensive ? <ThreadExpensiveGlyph /> : null}
      {waits ? <ThreadWaitsGlyph /> : null}
      {!line && display.showShell && display.shell ? (
        <span className="shrink-0 font-mono text-[0.78em] leading-[1.6] text-fg/muted">
          {display.shell}:
        </span>
      ) : null}
      <span className={`inline-flex min-w-0 items-center gap-x-[0.45rem] gap-y-[0.3rem] ${wrap}`}>
        {stages.map((stage, index) => (
          index === 0 ? (
            <span key={`stage:${index}`} className={`inline-flex ${stageFit(index)} max-w-full items-baseline gap-[0.3rem]`}>
              <ThreadCommandStageParts danger={danger} parts={stage} plainCode={plainCode} />
            </span>
          ) : (
            <span
              key={`stage:${index}`}
              className={`inline-flex ${stageFit(index)} max-w-full items-center gap-[0.3rem]`}
            >
              <ArrowRightIcon className="shrink-0 opacity-30" size={22} />
              <span className="inline-flex min-w-0 max-w-full items-baseline gap-[0.3rem]">
                <ThreadCommandStageParts danger={danger} parts={stage} plainCode={plainCode} />
              </span>
            </span>
          )
        ))}
      </span>
    </span>
  );
}
