/*
 * Exports:
 * - WorkbenchProviderDispatcherOptions: shared message admission and agent-message rendering, instruction selection, native relocation and post-admission hooks.
 * - default WorkbenchProviderDispatcher: obtain reload-safe provider handles with one process-wide steer-wait interruption path, and
 *   reach their in-admission deliveries by provider key.
 */
import type WorkbenchProvider from "./WorkbenchProvider";
import type { WorkbenchProviderOperation } from "./WorkbenchProvider";
import type { WorkbenchProviderKey } from "workbench-shared/workbench/provider/provider-registrations";
import type { WorkbenchThreadMessage } from "workbench-shared/workbench/thread/thread-actions";
import type { WorkbenchMessageContext, WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchAgentMessageInput } from "workbench-shared/workbench/provider/provider-thread";
import type { WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import type { WorkbenchThreadAdmissionTicket } from "../thread/WorkbenchThreadAdmissionController";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchProviderHandle from "./WorkbenchProviderHandle";
import type { WorkbenchProviderHandleOptions, WorkbenchProviderHiddenTurn } from "./WorkbenchProviderHandle";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";

const interruptSteerWaits: WorkbenchProviderHandleOptions["interruptSteerWaits"] = (threadId, sender) => {
  getProcessWorkbenchAgentMcpRequestRegistry().interruptForSteer(WorkbenchThreadIdSchema.parse(threadId), sender);
};

export type WorkbenchProviderDispatcherOptions = Partial<WorkbenchProviderHandleOptions>;

export default class WorkbenchProviderDispatcher {
  constructor(
    private readonly run: WorkbenchProviderOperation,
    private readonly options: WorkbenchProviderDispatcherOptions = {},
  ) {}

  private handle(key: WorkbenchProviderKey) {
    return new WorkbenchProviderHandle(key, this.run, {
      ...this.options,
      interruptSteerWaits: this.options.interruptSteerWaits ?? interruptSteerWaits,
    });
  }

  get(key: WorkbenchProviderKey): WorkbenchProvider {
    return this.handle(key);
  }

  renderAgentMessage(key: WorkbenchProviderKey, threadId: string, message: WorkbenchAgentMessage, context: WorkbenchMessageContext | undefined) {
    return this.handle(key).renderAgentMessage(threadId, message, context);
  }

  messageAgentWithinAdmission(key: WorkbenchProviderKey, input: WorkbenchAgentMessageInput, admission: WorkbenchThreadAdmissionTicket) {
    return this.handle(key).messageAgentWithinAdmission(input, admission);
  }

  hiddenTurnWithinAdmission(key: WorkbenchProviderKey, turn: WorkbenchProviderHiddenTurn, admission: WorkbenchThreadAdmissionTicket) {
    return this.handle(key).hiddenTurnWithinAdmission(turn, admission);
  }

  submitWithinAdmission(key: WorkbenchProviderKey, input: WorkbenchThreadMessage, admission: WorkbenchThreadAdmissionTicket) {
    return this.handle(key).submitWithinAdmission(input, admission);
  }

  startCompactionTurn(key: WorkbenchProviderKey, threadId: string, input: WorkbenchUserInput[], admission: WorkbenchThreadAdmissionTicket) {
    return this.handle(key).startCompactionTurn(threadId, input, admission);
  }
}
