/*
 * Exports:
 * - default AntigravityToolsController: resolve server-owned Antigravity MCP scopes, place wb calls in the transcript, prepare
 *   admitted commands, and answer agy's file-tool `PreToolUse` hook from the thread's claims.
 */
import path from "node:path";
import { z } from "workbench-shared/schema";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX } from "workbench-shared/workbench/thread/workbench-file-change";
import { describeHeldClaimDenial } from "../../lib/workbench/file-claim-check";
import type { WorkbenchProviderTools } from "../provider-execution";
import type AntigravityThreadOperations from "./AntigravityThreadOperations";
import type AntigravityTranscriptAdapter from "./AntigravityTranscriptAdapter";

/** agy's `PreToolUse` payload (Antigravity hooks docs, "Input and output contract"). */
const HookInputSchema = z.object({
  cwd: z.string().optional(),
  toolCall: z.object({ name: z.string(), args: z.record(z.string(), z.unknown()).optional() }).loose(),
}).loose();

const deny = (reason: string) => JSON.stringify({ decision: "deny", reason });

export default class AntigravityToolsController implements WorkbenchProviderTools {
  readonly prepareExecution: NonNullable<WorkbenchProviderTools["prepareExecution"]>;
  readonly transcript: NonNullable<WorkbenchProviderTools["transcript"]>;

  constructor(private readonly options: {
    threads: Pick<AntigravityThreadOperations, "resolveScope">;
    transcript: AntigravityTranscriptAdapter;
    prepareExecution: NonNullable<WorkbenchProviderTools["prepareExecution"]>;
  }) {
    this.prepareExecution = options.prepareExecution;
    this.transcript = {
      start: async (input, signal, context) => {
        signal.throwIfAborted();
        const turn = this.scope(context);
        return options.transcript.startToolTranscript({ threadId: turn.threadId, turnId: turn.turnId, tool: input.tool, arguments: input.arguments });
      },
      finish: (reference, result) => options.transcript.finishToolTranscript(reference, result),
      spilled: (reference, spill) => options.transcript.spilledToolTranscript(reference, spill),
    };
  }

  private scope(context: Parameters<WorkbenchProviderTools["caller"]>[2]) {
    if (!context) throw new Error("Antigravity MCP request has no server-owned client scope.");
    return this.options.threads.resolveScope(context.clientScope);
  }

  async caller(_metadata: Parameters<WorkbenchProviderTools["caller"]>[0], signal: AbortSignal, context?: Parameters<WorkbenchProviderTools["caller"]>[2]) {
    signal.throwIfAborted();
    const turn = this.scope(context);
    return { harness: "antigravity", threadId: turn.threadId, cwd: turn.cwd };
  }

  async describe() {
    return { shellDescription: "Run a shell command in the managed Workbench sandbox, or request Workbench approval for one outside-sandbox command." };
  }

  /** agy's file tools need the calling thread's claims; its hook fails open on errors, so every failure here denies. */
  async patchClaims(...[input, check, signal]: Parameters<WorkbenchProviderTools["patchClaims"]>) {
    try {
      signal.throwIfAborted();
      if (!input.callerThreadId) return deny("Workbench could not tell which thread is editing.");
      const hook = HookInputSchema.parse(JSON.parse(input.raw));
      const target = hook.toolCall.args?.Path;
      if (typeof target !== "string" || !target.trim()) return deny(`${hook.toolCall.name} named no Path.`);
      const cwd = hook.cwd?.trim() || (path.isAbsolute(target) ? path.dirname(target) : null);
      if (!cwd) return deny(`${hook.toolCall.name} named a relative Path with no working directory.`);
      const result = await check({ cwd, paths: [path.resolve(cwd, target)], threadId: WorkbenchThreadIdSchema.parse(input.callerThreadId) });
      signal.throwIfAborted();
      if (result.allowed) return "{}";
      if (result.modeDenial) return deny(result.modeDenial);
      if (!result.uncoveredPaths.length) return deny(describeHeldClaimDenial(result));
      return deny(`${WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX}${result.uncoveredPaths.join(", ")}. Claim every path before editing.`);
    } catch (error) {
      signal.throwIfAborted();
      return deny(`File claim check failed. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
