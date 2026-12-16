/*
 * Exports:
 * - ClaudeSessionTurn: the live turn a session scope names, as the bridge's session policy reads it.
 * - ClaudeSessionPolicyOptions: the bridge collaborators that policy reaches.
 * - claudeToolBatchCalls/claudeToolResults: the ordered call ids one Claude message issues with its native file edits, and the call outcomes one reports.
 * - createClaudeSessionHandlers: the bridge's session policy for live processes: track tool batches and unseen plain text from output,
 *   hint after plain assistant text, refuse a questionnaire whose introducing text went unseen, deny native Read where the thread's
 *   mode denies `read`, cut large native Reads short past the compaction notice, skip native edits after an earlier failed non-edit
 *   call in their batch, deny native edits whose path no active claim covers or a pending proposal holds, and end finished batches.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import type { HookInput, HookJSONOutput, SDKAssistantMessage, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import { BATCH_TURN_INTERRUPTION_TEXT, SKIPPED_AFTER_FAILURE_TEXT } from "workbench-shared/workbench/thread/tool-batch-turn-results";
import type { WorkbenchAgentBatchTurn, WorkbenchAgentMcpRequestRegistry } from "../../agent/workbench-agent-mcp-request-registry";
import { describeHeldClaimDenial, type WorkbenchFileClaimCheckResult } from "../../lib/workbench/file-claim-check";
import { CLAUDE_QUESTIONNAIRE_TOOL_NAME, type default as ClaudeCommentaryNudge } from "./ClaudeCommentaryNudge";
import { keepClaudeRead } from "./claude-read-keep";
import { CLAUDE_READ_TOOL_NAME, type ClaudeSessionHandlers, type ClaudeSessionHookContext, type ClaudeSessionHookStep } from "./ClaudeSessionHost";

export interface ClaudeSessionTurn {
  cwd: string;
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
  commentary: ClaudeCommentaryNudge;
}

export interface ClaudeSessionPolicyOptions {
  /** The live turn running in the session `scope`; null for one this generation does not hold. */
  turn(scope: string): ClaudeSessionTurn | null;
  checkFileClaims(request: { cwd: string; threadId: WorkbenchThreadId; paths: string[] }): Promise<WorkbenchFileClaimCheckResult>;
  recordNativeToolDenial(turnId: WorkbenchTurnId, toolUseId: string): void;
  /** Why the thread's workflow mode denies a tool, by its deny token, or null. */
  readModeToolDenial(request: { threadId: WorkbenchThreadId; toolName: string }): Promise<string | null>;
  /** The thread is past its compaction notice, so large native results reach the model cut short. */
  keepsResults(threadId: WorkbenchThreadId): boolean;
  /** The thread's provider tool batch, which orders serial wb shells and skips calls after a failure. */
  toolBatch: Pick<WorkbenchAgentMcpRequestRegistry, "awaitBatchTurn" | "declareToolBatch" | "endToolBatch" | "settleToolUse">;
}

const NATIVE_READ_DENY_TOKEN = "read";
const CLAUDE_FILE_EDIT_TOOL_NAMES = new Set(["Edit", "Write"]);
const BATCH_TURNS: ReadonlySet<unknown> = new Set<WorkbenchAgentBatchTurn>(["ready", "skipped", "interrupted"]);

export function claudeToolBatchCalls(content: SDKAssistantMessage["message"]["content"]) {
  const calls = content.flatMap(block => block.type === "tool_use" ? [block] : []);
  return {
    keys: calls.map(call => call.id),
    fileEdits: calls.flatMap(call => CLAUDE_FILE_EDIT_TOOL_NAMES.has(call.name) ? [call.id] : []),
  };
}

/** Every call ends in a result block, including calls Claude rejects before any hook runs. */
export function claudeToolResults(content: SDKUserMessage["message"]["content"]) {
  return typeof content === "string" ? [] : content.flatMap(block => (
    block.type === "tool_result" ? [{ key: block.tool_use_id, failed: block.is_error === true }] : []
  ));
}

const answer = (output: HookJSONOutput = {}): ClaudeSessionHookStep => ({ output });

const deny = (reason: string) => answer({
  hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason.slice(0, 1000),
  },
});

const hint = (hookEventName: "PostToolBatch" | "Stop", text: string | null) => answer(
  text ? { hookSpecificOutput: { hookEventName, additionalContext: text } } : {},
);

export function createClaudeSessionHandlers(options: ClaudeSessionPolicyOptions): ClaudeSessionHandlers {
  const { toolBatch } = options;

  const readHook = async (turn: ClaudeSessionTurn) => {
    try {
      const denial = await options.readModeToolDenial({ threadId: turn.threadId, toolName: NATIVE_READ_DENY_TOKEN });
      return denial ? deny(denial) : answer();
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : "unknown failure";
      logProcess({ source: "CLAUDE", subject: "workflow mode check", status: "failed", detail: "read denied", error: message });
      return deny(`Workflow mode check failed. ${message}`);
    }
  };

  /** A failure answers nothing, so the model still receives the whole read. */
  const keepReadHook = async (turn: ClaudeSessionTurn, input: Extract<HookInput, { hook_event_name: "PostToolUse" }>) => {
    try {
      if (!options.keepsResults(turn.threadId)) return answer();
      const kept = await keepClaudeRead(input.tool_response);
      return kept ? answer({
        hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: kept.output, additionalContext: kept.note },
      }) : answer();
    } catch (error) {
      logProcess({ source: "CLAUDE", subject: "kept read", status: "failed", detail: "read delivered whole", error });
      return answer();
    }
  };

  /** The batch wait is a step the host performs, so a bridge reload never waits on an earlier call. */
  const editHook = async (
    turn: ClaudeSessionTurn,
    input: Extract<HookInput, { hook_event_name: "PreToolUse" }>,
    context: ClaudeSessionHookContext,
  ): Promise<ClaudeSessionHookStep> => {
    const toolInput = input.tool_input;
    const filePath = toolInput !== null && typeof toolInput === "object" && "file_path" in toolInput
      && typeof toolInput.file_path === "string" && toolInput.file_path.trim() ? toolInput.file_path : null;
    if (!filePath) return deny(`${input.tool_name} requires file_path before Workbench can check claims.`);
    const toolUseId = context.toolUseId ?? input.tool_use_id;
    if (!context.waited) return { wait: toolBatch.awaitBatchTurn(toolUseId, context.signal, input.tool_name, 0) };
    try {
      if (!BATCH_TURNS.has(context.waited.value)) throw new Error("The tool batch returned an unknown turn.");
      if (context.waited.value !== "ready") {
        return deny(context.waited.value === "skipped" ? SKIPPED_AFTER_FAILURE_TEXT : BATCH_TURN_INTERRUPTION_TEXT);
      }
      const result = await options.checkFileClaims({ cwd: turn.cwd, threadId: turn.threadId, paths: [path.resolve(turn.cwd, filePath)] });
      if (result.allowed) return answer();
      if (result.modeDenial) return deny(result.modeDenial);
      // Only claim denials carry the transcript's unclaimed-change presentation.
      if (!result.uncoveredPaths.length) return deny(describeHeldClaimDenial(result));
      options.recordNativeToolDenial(turn.turnId, toolUseId);
      return deny(`Unclaimed file changes: ${result.uncoveredPaths.join(", ")}. Claim every path before editing.`);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : "unknown failure";
      logProcess({ source: "CLAUDE", subject: "file claim check", status: "failed", detail: "edit denied", error: message });
      return deny(`File claim check failed. ${message}`);
    }
  };

  return {
    // Claude yields a message before running its calls, and each call's result as it ends: the batch's one source of
    // order and outcomes, covering failures Claude raises without running a hook.
    observe(scope: string, message: SDKMessage) {
      const turn = options.turn(scope);
      if (!turn) return;
      turn.commentary.observe(message);
      if (message.type === "assistant" && !message.parent_tool_use_id) {
        const { keys, fileEdits } = claudeToolBatchCalls(message.message.content);
        if (keys.length) toolBatch.declareToolBatch(turn.threadId, message.message.id, keys, fileEdits);
      } else if (message.type === "user" && !message.parent_tool_use_id && !("isReplay" in message && message.isReplay)) {
        for (const { key, failed } of claudeToolResults(message.message.content)) toolBatch.settleToolUse(key, failed);
      } else if (message.type === "result") {
        toolBatch.endToolBatch(turn.threadId);
      }
    },
    async hook(scope, input, context) {
      const turn = options.turn(scope);
      if (!turn) return answer();
      switch (input.hook_event_name) {
        case "PostToolBatch":
          toolBatch.endToolBatch(turn.threadId);
          return hint("PostToolBatch", turn.commentary.afterToolBatch());
        case "Stop":
          return hint("Stop", turn.commentary.beforeStop(input.last_assistant_message));
        case "PreToolUse":
          if (input.tool_name === CLAUDE_QUESTIONNAIRE_TOOL_NAME) {
            const refusal = turn.commentary.beforeQuestionnaire(context.toolUseId ?? input.tool_use_id);
            return refusal ? deny(refusal) : answer();
          }
          if (input.tool_name === CLAUDE_READ_TOOL_NAME) return await readHook(turn);
          if (CLAUDE_FILE_EDIT_TOOL_NAMES.has(input.tool_name)) return await editHook(turn, input, context);
          return answer();
        case "PostToolUse":
          return input.tool_name === CLAUDE_READ_TOOL_NAME ? await keepReadHook(turn, input) : answer();
        default:
          return answer();
      }
    },
  };
}
