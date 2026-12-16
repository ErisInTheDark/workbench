/*
 * Exports:
 * - DelegationRequestSchema/DelegationRequest: one `act` call: answer, approve, message, review, manage or launch, for the user.
 * - DelegationTarget/DelegationProject: the thread an action acts on, or the project a launch starts in.
 * - WorkbenchDelegationPorts: the caller, grants, the user's ask, target lookup, and the owner each action runs through.
 * - default WorkbenchDelegationController: let a personal agent act for the user only with the user's say: a standing grant of that
 *   action, or an ask answered Approve (once) or Always (grants the asking thread); every action runs through the owner the app uses,
 *   naming the agent as its delegate.
 */
import { z } from "workbench-shared/schema";
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import {
  DELEGATED_MANAGE_OPERATIONS, type DelegatedAction, type ThreadGrantSubject,
} from "workbench-shared/workbench/thread/thread-grants";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";

const id = z.string().trim().min(1);
const target = { threadId: id };

export const DelegationRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("answer"), ...target, requestKey: id, answers: z.record(z.string(), z.array(z.string()).max(32)) }).strict(),
  z.object({ action: z.literal("approve"), ...target, requestKey: id, decision: z.enum(["approve", "always", "deny"]) }).strict(),
  z.object({ action: z.literal("message"), ...target, message: z.string().trim().min(1).max(100_000) }).strict(),
  z.object({
    action: z.literal("review"), ...target, proposalId: id, verdict: z.enum(["accept", "rescind"]),
    title: z.string().trim().min(1).optional(), description: z.string().optional(),
  }).strict(),
  z.object({ action: z.literal("manage"), ...target, operation: z.enum(DELEGATED_MANAGE_OPERATIONS) }).strict(),
  /** Exactly one of `projectId` (a new task) or `chat` (a new chat in this daemon's own project). */
  z.object({ action: z.literal("launch"), projectId: id.optional(), chat: z.literal(true).optional(), message: z.string().trim().min(1).max(100_000) }).strict(),
]);
export type DelegationRequest = z.infer<typeof DelegationRequestSchema>;

const BodySchema = z.object({
  callerThreadId: id, cwd: id, request: DelegationRequestSchema, confirmBlockUntilUserAvailability: z.literal(true).optional(),
}).strict();

/** The thread an action acts on. */
export interface DelegationTarget { threadId: string; projectId: string; title: string }
/** Where a launch starts its thread. */
export interface DelegationProject { projectId: string; name: string; chat: boolean }
type Place<Action extends DelegationRequest["action"]> = Action extends "launch" ? DelegationProject : DelegationTarget;

export interface WorkbenchDelegationPorts {
  resolveCaller(threadId: string, cwd: string): Promise<{ threadId: string; title: string }>;
  holds(threadId: string, subject: ThreadGrantSubject): Promise<boolean>;
  grant(threadId: string, subject: ThreadGrantSubject): Promise<unknown>;
  /** Asks the user on the caller's thread; throws when they are away and blocking was not confirmed. */
  ask(caller: { threadId: string; cwd: string }, permission: WorkbenchPermissionSubject, ask: {
    justification: string; confirmBlockUntilUserAvailability?: true; signal: AbortSignal;
  }): Promise<McpToolRequestDecision>;
  readThread(threadId: string): Promise<DelegationTarget | null>;
  /** The project a launch names, or this daemon's own for a chat; null when there is no such project. */
  launchProject(choice: { projectId: string } | { chat: true }): DelegationProject | null;
  /** Each returns the agent-facing outcome text; failures throw and reach the agent as its error. */
  run: {
    [Action in DelegationRequest["action"]]: (
      request: Extract<DelegationRequest, { action: Action }>, delegate: ThreadDelegate, place: Place<Action>, signal: AbortSignal,
    ) => Promise<string>;
  };
}

function plain(body: string, status = 200) {
  return new Response(`${body.trimEnd()}\n`, { status, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}

const MANAGE_WORDS: Record<DelegationManage["operation"], string> = {
  archive: "Archive", restore: "Restore", settle: "Settle", stop: "Stop", done: "Mark done", "needs-attention": "Mark needing attention",
};
type DelegationManage = Extract<DelegationRequest, { action: "manage" }>;

/** What the user is asked to allow, in their words. */
function describe(request: DelegationRequest, place: DelegationTarget | DelegationProject) {
  const on = "title" in place ? ` in "${place.title || "Untitled thread"}"` : "";
  switch (request.action) {
    case "answer": return `Answer questionnaire ${request.requestKey}${on}: ${Object.entries(request.answers).map(([question, answers]) => `${question}: ${answers.join(", ")}`).join("; ")}`;
    case "approve": return `${request.decision === "deny" ? "Deny" : request.decision === "always" ? "Always allow" : "Approve"} request ${request.requestKey}${on}`;
    case "message": return `Send as you${on}:\n${request.message}`;
    case "review": return `${request.verdict === "accept" ? "Accept" : "Rescind"} proposal ${request.proposalId}${on}${request.title ? ` as "${request.title}"` : ""}`;
    case "manage": return `${MANAGE_WORDS[request.operation]}${on}`;
    case "launch": return "name" in place ? `Start a new ${place.chat ? "chat" : `task in ${place.name}`}:\n${request.message}` : request.message;
  }
}

function failure(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export default class WorkbenchDelegationController {
  constructor(private readonly ports: WorkbenchDelegationPorts) {}

  async execute(body: object, signal: AbortSignal) {
    const parsed = BodySchema.safeParse(body);
    if (!parsed.success) return plain(`Invalid act request.\n${parsed.error.issues.slice(0, 5).map(issue => issue.message).join("\n")}`, 400);
    const { callerThreadId, cwd, request, confirmBlockUntilUserAvailability } = parsed.data;
    const caller = await this.ports.resolveCaller(callerThreadId, cwd);
    const place = await this.place(request);
    if (typeof place === "string") return plain(place, 400);
    if ("title" in place && place.threadId === caller.threadId) return plain("Act on other threads; your own thread is yours to run directly.", 400);
    const action: DelegatedAction = request.action;
    const grant: ThreadGrantSubject = { kind: "delegation", action };
    const detail = describe(request, place);
    if (!await this.ports.holds(caller.threadId, grant)) {
      const decision = await this.ports.ask({ threadId: caller.threadId, cwd }, {
        kind: "delegation", action, detail,
        ...("title" in place ? { targetThreadId: place.threadId, targetTitle: place.title } : {}),
      }, {
        justification: detail, signal,
        ...confirmBlockUntilUserAvailability ? { confirmBlockUntilUserAvailability } : {},
      });
      if (decision === "deny") return plain("The user did not let you do that.");
      if (decision === "always") await this.ports.grant(caller.threadId, grant);
    }
    const delegate = { threadId: caller.threadId, title: caller.title };
    const run = this.ports.run[request.action] as (
      request: DelegationRequest, delegate: ThreadDelegate, place: DelegationTarget | DelegationProject, signal: AbortSignal,
    ) => Promise<string>;
    try {
      return plain(await run(request, delegate, place, signal));
    } catch (error) {
      if (signal.aborted) throw error;
      return plain(failure(error), 400);
    }
  }

  /** The thread or project the action works on, or why it cannot; checked before the user is asked. */
  private async place(request: DelegationRequest): Promise<DelegationTarget | DelegationProject | string> {
    if (request.action !== "launch") return await this.ports.readThread(request.threadId) ?? `Thread ${request.threadId} is not on this daemon.`;
    if (Boolean(request.projectId) === Boolean(request.chat)) return "Pass exactly one of a project or chat.";
    const project = this.ports.launchProject(request.projectId ? { projectId: request.projectId } : { chat: true });
    return project ?? (request.projectId ? `Project ${request.projectId} is not on this daemon.` : "This daemon has no chat project.");
  }
}
