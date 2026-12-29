/*
 * Exports:
 * - ProviderToolMetadataSchema/ProviderToolMetadata: uninterpreted JSON metadata delivered to the selected provider.
 * - WorkbenchProviderCaller: validated WB identity and authoritative working directory.
 * - ProviderToolRequestContext/WorkbenchProviderTools: server-read MCP scope, provider caller identity, and provider-prepared sandbox execution.
 * - WorkbenchAdmittedExecution: daemon-owned caller and resolved one-command permissions.
 * - WorkbenchShellRun/WorkbenchPreparedShell: plain prepared commands the exec node (or, for mirrored threads, their peer)
 *   runs outside every provider generation.
 * - WorkbenchShellRunResult: command exit status, captured output, and expensive-queue wait.
 * - WorkbenchPatchClaimCheck: shared claim policy called with validated WB ownership.
 * - ProviderToolResultSchema/ProviderToolResult: complete JSON-safe MCP result evidence.
 * - WorkbenchToolTranscriptReference/WorkbenchToolTranscript: pinned tool capture across provider generations.
 */
import { z } from "workbench-shared/schema";
import type { JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchThreadId, WorkbenchTurnId, WorkbenchItemId } from "workbench-shared/workbench/identity";
import type { WorkbenchShellResult } from "workbench-shared/workbench/commands/workbench-shell-command";
import type { CodexExecRequest } from "./codex/codex-exec-protocol";
import type { WorkbenchFileClaimCheckResult } from "../lib/workbench/file-claim-check";
import type { ToolResultSpill } from "../database/transcript/workbench-transcript-types";

const jsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number(), z.string(), z.array(jsonValue), z.record(z.string(), jsonValue),
]));
export const ProviderToolMetadataSchema = z.record(z.string(), jsonValue);
export type ProviderToolMetadata = z.infer<typeof ProviderToolMetadataSchema>;
export const ProviderToolResultSchema = z.object({
  content: z.array(jsonValue),
  structuredContent: jsonValue.optional(),
  _meta: jsonValue.optional(),
  isError: z.boolean().optional(),
});
export type ProviderToolResult = z.infer<typeof ProviderToolResultSchema>;

export interface WorkbenchToolTranscriptReference {
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
  itemId: WorkbenchItemId;
  sourceId: string;
  parentId: string;
  tool: string;
  arguments: JsonValue;
  startedAt: number;
  /** Exact provider model response that issued this call, when the provider names one. */
  modelResponse?: string;
}

export interface WorkbenchToolTranscript {
  start(input: { tool: string; arguments: JsonValue; metadata: ProviderToolMetadata }, signal: AbortSignal, context?: ProviderToolRequestContext): Promise<WorkbenchToolTranscriptReference | null>;
  finish(reference: WorkbenchToolTranscriptReference, result: ProviderToolResult): Promise<void>;
  /** The finished result's model-facing copy spilled; the recorded result stays whole. */
  spilled(reference: WorkbenchToolTranscriptReference, spill: ToolResultSpill): Promise<void>;
}

export interface ProviderToolRequestContext {
  clientScope: string;
  /** Transcript item and turn already admitted for this tool call, when the provider records one. */
  itemId?: WorkbenchItemId;
  turnId?: WorkbenchTurnId;
}

export interface WorkbenchProviderCaller {
  harness: string;
  threadId: WorkbenchThreadId;
  cwd: string;
}

export interface WorkbenchAdmittedExecution {
  caller: WorkbenchProviderCaller;
  command: string[];
  cwd: string;
  permissions:
    | { mode: "restricted"; writableRoots: string[]; network: boolean }
    | { mode: "approved-unrestricted" };
  timeoutMs?: number;
  /** Queue for a machine-wide expensive-command slot before running. */
  expensive?: boolean;
}

/**
 * A fully admitted command as plain data. Providers prepare it inside their generation; the exec node runs it,
 * so a long command never holds a provider, core or MCP generation.
 */
export type WorkbenchShellRun = { label: string; expensive: boolean } & (
  | { kind: "sandboxed"; request: CodexExecRequest }
  | { kind: "approved"; request: WorkbenchAdmittedExecution & { permissions: { mode: "approved-unrestricted" } } }
  /** Runs in a mirror peer's folder through its call's own executor; the exec node never runs it here. */
  | { kind: "mirror"; request: { peer: string; cwd: string; command: string } }
);

export type WorkbenchShellRunResult = Pick<WorkbenchShellResult, "exitCode" | "stdout" | "stderr" | "queuedMs">;

export interface WorkbenchPreparedShell {
  run: WorkbenchShellRun;
  cwd: string;
  shell: WorkbenchShellResult["shell"];
}

export type WorkbenchPatchClaimCheck = (request: {
  cwd: string; paths: string[]; threadId: WorkbenchThreadId;
}) => Promise<WorkbenchFileClaimCheckResult>;

export interface WorkbenchProviderTools {
  transcript?: WorkbenchToolTranscript;
  /** Prepare a Workbench-admitted command in this provider's sandbox; the exec node runs it. */
  prepareExecution?: (request: WorkbenchAdmittedExecution, signal: AbortSignal) => Promise<WorkbenchShellRun>;
  patchClaims(input: { raw: string; callerThreadId: string | null }, check: WorkbenchPatchClaimCheck, signal: AbortSignal): Promise<string>;
  describe(): Promise<{
    /** Workbench hosts the shell tool and admits every command; the provider supplies `caller` and `prepareExecution`. */
    shellDescription: string;
    /**
     * The request `_meta` key under which the provider names each call, matching the ids its tool batches declare.
     * Naming calls orders them, so it also offers `parallel` shells: the shell is advertised read-only, the only way
     * the client overlaps calls, which grants nothing since Workbench still admits every command.
     */
    toolUseIdMeta?: string;
    /** One connection serves every thread, so its preloaded list carries every audience's tools and each call is gated. */
    connectionSpansThreads?: boolean;
    /**
     * Workbench lists the user-message tool and acknowledges it without a transcript item: the provider's transcript
     * adapter renders the call's streamed input as commentary under the call's own reference.
     */
    hostsUserMessage?: boolean;
    /** `_meta` entries every listed tool carries, for client behaviour the provider documents per tool. */
    toolMeta?: Readonly<Record<string, unknown>>;
    /** The model sees a successful result's structured content instead of its text, so Workbench sends only the text. */
    modelReadsStructuredContent?: boolean;
    /** Code-mode tools are called only from model-written scripts, so their results reach a program; the provider bounds what the script returns. */
    nestsCodeModeTools?: boolean;
    /** The provider lets the model leave a running long wait and return to it, so Workbench offers no wait `timeoutMs`. */
    yieldsLongWaits?: boolean;
  }>;
  caller(metadata: ProviderToolMetadata, signal: AbortSignal, context?: ProviderToolRequestContext): Promise<WorkbenchProviderCaller>;
}
