/*
 * Exports:
 * - CLAUDE_COMMENTARY_HINT: hidden context telling Claude its plain text is not shown and where user-visible text goes.
 * - CLAUDE_QUESTIONNAIRE_TOOL_NAME: model-visible wb MCP questionnaire tool the nudge may refuse.
 * - CLAUDE_QUESTIONNAIRE_CONTEXT_HINT: why a questionnaire was refused while the text introducing it went unseen.
 * - ClaudeCommentaryNudgeState: the nudge's plain state, carried across bridge reloads with its turn.
 * - default ClaudeCommentaryNudge: per-turn state deciding when Claude's plain assistant text earns a hint or refuses a questionnaire.
 */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { isVisibleWorkbenchAgentMessageText, WORKBENCH_TURN_END_MARKER } from "workbench-shared/workbench/thread/thread-turn-end-marker";
import { QUESTIONNAIRE_TOOL } from "workbench-shared/workbench/thread/workflow-modes";
import { CLAUDE_COMMENTARY_TOOL_NAME } from "./claude-commentary-tool";

export const CLAUDE_COMMENTARY_HINT = "Workbench does not show plain assistant text to the user. Resend anything the user needs to read "
  + `with \`${CLAUDE_COMMENTARY_TOOL_NAME}\`; outside that tool, write only the final \`${WORKBENCH_TURN_END_MARKER}\`.`;
export const CLAUDE_QUESTIONNAIRE_TOOL_NAME = `mcp__wb__${QUESTIONNAIRE_TOOL}`;
export const CLAUDE_QUESTIONNAIRE_CONTEXT_HINT = "Questionnaire not shown: the plain text before it never reached the user, so they would "
  + `answer without its context. Send that text with \`${CLAUDE_COMMENTARY_TOOL_NAME}\`, then ask again.`;

export interface ClaudeCommentaryNudgeState {
  strayText: boolean;
  /** Stray text no commentary call has followed yet. */
  unsentText: boolean;
  /** Questionnaire calls issued while text was unsent. */
  blindAsks: string[];
  hintedLastStop: boolean;
}

export default class ClaudeCommentaryNudge {
  private strayText: boolean;
  private unsentText: boolean;
  private blindAsks: string[];
  private hintedLastStop: boolean;

  /** Fields an older bridge's snapshot lacks start empty. */
  constructor(restored?: Partial<ClaudeCommentaryNudgeState>) {
    this.strayText = restored?.strayText ?? false;
    this.unsentText = restored?.unsentText ?? false;
    this.blindAsks = restored?.blindAsks ?? [];
    this.hintedLastStop = restored?.hintedLastStop ?? false;
  }

  /** Plain state a reloading bridge hands its replacement with the turn. */
  snapshot(): ClaudeCommentaryNudgeState {
    return { strayText: this.strayText, unsentText: this.unsentText, blindAsks: [...this.blindAsks], hintedLastStop: this.hintedLastStop };
  }

  /**
   * Must see every output message as it arrives, ahead of the hooks that follow it. Blocks are judged in order, across
   * split messages too, so a questionnaire is blind only when no commentary call sent the text before it.
   */
  observe(message: SDKMessage) {
    if (message.type !== "assistant" || message.parent_tool_use_id) return;
    for (const block of message.message.content) {
      if (block.type === "text" && isVisibleWorkbenchAgentMessageText(block.text)) {
        this.strayText = true;
        this.unsentText = true;
      } else if (block.type === "tool_use" && block.name === CLAUDE_COMMENTARY_TOOL_NAME) {
        this.unsentText = false;
      } else if (block.type === "tool_use" && block.name === CLAUDE_QUESTIONNAIRE_TOOL_NAME && this.unsentText) {
        this.blindAsks.push(block.id);
      }
    }
  }

  /** A questionnaire blocks inside its batch, so a blind one is caught here, before the user answers without context. */
  beforeQuestionnaire(toolUseId: string): string | null {
    if (!this.blindAsks.includes(toolUseId)) return null;
    this.clearUnseen();
    return CLAUDE_QUESTIONNAIRE_CONTEXT_HINT;
  }

  afterToolBatch(): string | null {
    const stray = this.strayText;
    this.clearUnseen();
    return stray ? CLAUDE_COMMENTARY_HINT : null;
  }

  /** A hinted stop continues the turn; never hinting two stops in a row lets a model that ignores the hint still end. */
  beforeStop(lastAssistantText: string | undefined): string | null {
    this.clearUnseen();
    const hint = !this.hintedLastStop && lastAssistantText !== undefined && isVisibleWorkbenchAgentMessageText(lastAssistantText);
    this.hintedLastStop = hint;
    return hint ? CLAUDE_COMMENTARY_HINT : null;
  }

  /** One hint or refusal answers all text seen so far. */
  private clearUnseen() {
    this.strayText = false;
    this.unsentText = false;
    this.blindAsks = [];
  }
}
