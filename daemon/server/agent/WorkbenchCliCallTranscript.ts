/*
 * Exports:
 * - WorkbenchCliCall: one wb CLI call a thread made: the tool it runs, its rendered input and its CLI arguments.
 * - WorkbenchCliCallRecording: a recorded call's stop signal and its finish.
 * - WorkbenchCliCallTranscriptPorts: live-turn, identity, transcript and call-registry owners the recorder writes through.
 * - default WorkbenchCliCallTranscript: record a thread's wb CLI call during its live turn as a Workbench `wb` tool item, running
 *   then finished with the result its MCP call would get, and stoppable from that row; recording failures never fail the call.
 */
import { randomUUID } from "node:crypto";
import type { WorkbenchItemId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { DaemonTranscriptRegistration } from "../daemon-runtime-objects";
import type { WorkbenchTranscriptItemLifecycle } from "../database/transcript/workbench-transcript-types";
import type { WorkbenchToolCallResult } from "../lib/workbench/cli/workbench-agent-cli-responses";
import { ProviderToolMetadataSchema, ProviderToolResultSchema } from "../providers/provider-execution";
import type WorkbenchTranscriptIdentityController from "../transcript/WorkbenchTranscriptIdentityController";
import type { WorkbenchAgentMcpRequestRegistry } from "./workbench-agent-mcp-request-registry";

/** CLI calls register beside MCP calls under their own client scope, keyed by their item source. */
const CLI_CALL_CLIENT_SCOPE = "wb-cli";

export interface WorkbenchCliCall {
  threadId: WorkbenchThreadId;
  tool: string;
  input: object;
  /** The arguments after `wb`, as the launcher sent them. */
  argv: readonly string[];
}

export interface WorkbenchCliCallRecording {
  /** Aborts when the user stops the call from its row. */
  signal: AbortSignal;
  finish(result: WorkbenchToolCallResult): Promise<void>;
}

export interface WorkbenchCliCallTranscriptPorts {
  /** The thread's running turn, or null when it has none. */
  liveTurn(threadId: WorkbenchThreadId): Promise<WorkbenchTurnId | null>;
  items: Pick<WorkbenchTranscriptIdentityController, "admit">;
  transcript: Pick<DaemonTranscriptRegistration, "record">;
  calls: Pick<WorkbenchAgentMcpRequestRegistry, "register">;
  now(): number;
  logFailure(subject: string, error: unknown): void;
}

type McpToolCallItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

interface StartedCall {
  itemId: WorkbenchItemId;
  item: McpToolCallItem;
  startedAt: number;
  turnId: WorkbenchTurnId;
}

export default class WorkbenchCliCallTranscript {
  /** Owns this recorder's registry entries; MCP runtime drains never reach them, since the CLI controller drains its own calls. */
  private readonly owner = {};

  constructor(private readonly ports: WorkbenchCliCallTranscriptPorts) {}

  /** Records the call as running; null when the thread has no live turn or recording failed, so the call runs unrecorded. */
  async begin(call: WorkbenchCliCall): Promise<WorkbenchCliCallRecording | null> {
    const reference = `cli:${randomUUID()}`;
    let started: StartedCall | null;
    try {
      started = await this.start(call, reference);
    } catch (error) {
      this.ports.logFailure(`${call.tool} cli transcript start`, error);
      return null;
    }
    if (!started) return null;
    const registration = this.ports.calls.register(CLI_CALL_CLIENT_SCOPE, reference, {
      owner: this.owner, steerInterruptible: false, toolName: call.tool,
    });
    registration.setWorkbenchThreadId(call.threadId);
    registration.setStopReferences([started.itemId]);
    const recorded = started;
    return {
      signal: registration.signal,
      finish: async (result) => {
        registration.unregister();
        try {
          await this.finish(call, recorded, result);
        } catch (error) {
          this.ports.logFailure(`${call.tool} cli transcript finish`, error);
        }
      },
    };
  }

  private async start(call: WorkbenchCliCall, reference: string): Promise<StartedCall | null> {
    const turnId = await this.ports.liveTurn(call.threadId);
    if (!turnId) return null;
    const [identity] = await this.ports.items.admit([{
      threadId: call.threadId, sources: [{ turnId, kind: "stable", reference }],
    }]);
    const startedAt = this.ports.now();
    const item: McpToolCallItem = {
      type: "mcpToolCall", id: identity!.itemId, server: "wb", tool: call.tool,
      // Rendered input is plain data, but its schema output may hold values JSON drops.
      arguments: ProviderToolMetadataSchema.parse(JSON.parse(JSON.stringify(call.input))),
      cliArgv: [...call.argv], status: "inProgress",
      appContext: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
    };
    const started = { itemId: identity!.itemId, item, startedAt, turnId };
    await this.record(call.threadId, started, item, "streaming", startedAt);
    return started;
  }

  private async finish(call: WorkbenchCliCall, started: StartedCall, result: WorkbenchToolCallResult) {
    const observedAt = this.ports.now();
    const parsed = ProviderToolResultSchema.parse(JSON.parse(JSON.stringify(result)));
    await this.record(call.threadId, started, {
      ...started.item,
      status: result.isError ? "failed" : "completed",
      result: { content: parsed.content, structuredContent: parsed.structuredContent ?? null, _meta: parsed._meta ?? null },
      durationMs: Math.max(0, observedAt - started.startedAt),
    }, "completed", observedAt);
  }

  private async record(
    threadId: WorkbenchThreadId, started: Pick<StartedCall, "itemId" | "turnId">, item: McpToolCallItem,
    lifecycle: WorkbenchTranscriptItemLifecycle, observedAt: number,
  ) {
    await this.ports.transcript.record([{
      kind: "item", threadId, turnId: started.turnId, publicItemId: started.itemId, item, lifecycle, observedAt,
    }], { source: "workbench" });
  }
}
