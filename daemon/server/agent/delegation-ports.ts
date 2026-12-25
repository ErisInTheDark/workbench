/*
 * Exports:
 * - DelegationOwners: the daemon owners a personal agent's actions run through, the same ones the app's own controls call.
 * - createDelegationPorts: the delegation controller's ports over those owners: the user's ask on the agent's thread, and each action
 *   carried out on its target with the agent named as delegate.
 */
import { randomUUID } from "node:crypto";
import type { DaemonRuntimeObjects } from "../daemon-runtime-objects";
import type { WorkbenchApprovalDecision } from "workbench-shared/workbench/provider/provider-approval";
import { GitCheckpointProposalSchema } from "workbench-shared/workbench/git/checkpoint-contracts";
import {
  MCP_TOOL_REQUEST_ALWAYS, MCP_TOOL_REQUEST_QUESTION_ID, mcpToolRequestDecision, mcpToolRequestQuestions, mcpToolRequestResponse,
} from "workbench-shared/workbench/mcp/mcp-tool-request";
import { NetworkAccessDecision } from "workbench-shared/workbench/network/network-access";
import {
  createDelegatedInputText, createDelegatedProposalSubject, type DelegatedInputKind, type ThreadDelegate,
} from "workbench-shared/workbench/thread/thread-delegation";
import type { DelegatedManageOperation } from "workbench-shared/workbench/thread/thread-grants";
import { ProjectIdSchema, WorkbenchThreadIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchDelegationPorts, DelegationTarget } from "./WorkbenchDelegationController";

export interface DelegationOwners {
  /** The calling managed thread, its project and title. */
  resolveCaller(threadId: string, cwd: string): Promise<{ threadId: string; projectId: string; title: string }>;
  /** A thread this daemon has recorded; never one a provider would admit on request. */
  heldThread(threadId: string): Promise<{ threadId: string; projectId: string } | null>;
  projects(): ReadonlyArray<{ id: string; name: string; kind: string }>;
  projectRoot(projectId: string): Promise<string>;
  /** Has a connected app write the grants a pending network prompt on this daemon's thread asks for. */
  relayNetworkGrant(threadId: string, requestKey: string, signal: AbortSignal): Promise<void>;
  executeGitArc(body: object, signal: AbortSignal): Promise<Response>;
  threadState: DaemonRuntimeObjects["threadState"];
  questionnaires: DaemonRuntimeObjects["questionnaires"];
  questionnaireResponses: DaemonRuntimeObjects["questionnaireResponses"];
  approvals: DaemonRuntimeObjects["approvals"];
  grants: DaemonRuntimeObjects["threadGrants"];
  threadActions: DaemonRuntimeObjects["threadActions"];
  inbox: Pick<DaemonRuntimeObjects["threadInbox"], "liveSteer">;
  launches: DaemonRuntimeObjects["launches"];
}

const STATE_CONNECTION = "personal-agent";

/** Approvals offer once, for the session, or decline; a delegate's Always is the session choice, never a remembered rule. */
const APPROVAL_DECISIONS: Record<"approve" | "always" | "deny", WorkbenchApprovalDecision> = {
  approve: { kind: "allowOnce" }, always: { kind: "allowSession" }, deny: { kind: "decline" },
};

function delegatedText(text: string, delegate: ThreadDelegate, kind: DelegatedInputKind = "input", subject = ""): WorkbenchUserInput {
  return { type: "text", text: createDelegatedInputText(text, delegate, kind, subject), text_elements: [] };
}

export function createDelegationPorts(owners: DelegationOwners): WorkbenchDelegationPorts {
  const controller = owners.threadState.controller;
  const readEntry = async (target: DelegationTarget) => {
    const entry = await controller.getCanonicalThreadEntry(ProjectIdSchema.parse(target.projectId), threadId(target));
    if (!entry || entry.entryKind === "draft") throw new Error("That thread is no longer listed.");
    return entry;
  };
  const threadId = (target: DelegationTarget): WorkbenchThreadId => WorkbenchThreadIdSchema.parse(target.threadId);
  const mutate = async (request: Parameters<typeof controller.handleRequest>[1], refused: string) => {
    const response = await controller.handleRequest(STATE_CONNECTION, request);
    if (response.error) throw new Error(response.error.message);
    const result: unknown = response.result;
    if (result && typeof result === "object" && "accepted" in result && result.accepted === false) throw new Error(refused);
  };
  /** Review and manage leave no input of their own, so a quiet record tells the thread's agent and the user who acted. */
  const notice = async (
    target: DelegationTarget, text: string, delegate: ThreadDelegate, kind: Exclude<DelegatedInputKind, "input">, subject = "",
  ) => {
    try {
      await owners.inbox.liveSteer(threadId(target), {
        clientMessageId: randomUUID(), input: [delegatedText(text, delegate, kind, subject)],
      }, { otherwise: "hold" });
      return "";
    } catch (error) {
      return ` Its thread was not told (${error instanceof Error ? error.message : String(error)}).`;
    }
  };
  const respond = async (
    target: DelegationTarget, requestKey: string,
    response: Parameters<DelegationOwners["questionnaireResponses"]["respond"]>[0]["response"], delegate: ThreadDelegate,
  ) => {
    const result = await owners.questionnaireResponses.respond({ projectId: target.projectId, threadId: target.threadId, requestKey, response, delegate });
    if (!result.ok) throw new Error("That thread compacts before it can take an answer; try again once it has.");
  };
  const setStatus = async (target: DelegationTarget, status: "completed" | "needsAttention") => {
    await mutate({ method: "workbench/thread-state/status/set", projectId: target.projectId, threadId: threadId(target), status },
      "Only an unarchived top-level thread its agent is not running can be marked.");
  };
  const manage: Record<DelegatedManageOperation, (target: DelegationTarget) => Promise<string>> = {
    archive: async target => {
      const entry = await readEntry(target);
      if (entry.entryKind !== "thread" || (entry.lifecycle.kind !== "completed" && entry.lifecycle.kind !== "stopped")) {
        throw new Error("Only done or stopped top-level threads can be archived.");
      }
      await mutate({ method: "workbench/thread-state/archive/set", projectId: target.projectId, threadId: threadId(target), archived: true },
        "The thread changed before it could be archived.");
      return "Archived";
    },
    restore: async target => {
      await mutate({ method: "workbench/thread-state/restore", projectId: target.projectId, threadId: threadId(target) },
        "The thread changed before it could be restored.");
      return "Restored";
    },
    settle: async target => {
      await mutate({ method: "workbench/thread-state/settle", projectId: target.projectId, threadId: threadId(target) },
        "That thread cannot settle now: it is still working, or its Git work holds it.");
      return "Settled";
    },
    stop: async target => {
      await owners.threadActions.stopThread(threadId(target), "userStopped");
      return "Stopped";
    },
    done: async target => { await setStatus(target, "completed"); return "Marked {thread} done"; },
    "needs-attention": async target => { await setStatus(target, "needsAttention"); return "Marked {thread} as needing attention"; },
  };

  return {
    resolveCaller: async (callerThreadId, cwd) => {
      const caller = await owners.resolveCaller(callerThreadId, cwd);
      return { threadId: caller.threadId, title: caller.title };
    },
    holds: async (callerThreadId, subject) => await owners.grants.holds(callerThreadId, subject),
    grant: async (callerThreadId, subject) => await owners.grants.record(callerThreadId, subject),
    ask: async (caller, permission, ask) => mcpToolRequestDecision(await owners.questionnaires.request({
      callerThreadId: WorkbenchThreadIdSchema.parse(caller.threadId), cwd: caller.cwd, permission,
      questions: mcpToolRequestQuestions(ask.justification, "delegate"),
      confirmBlockUntilUserAvailability: ask.confirmBlockUntilUserAvailability,
    }, ask.signal)),
    readThread: async id => {
      const held = await owners.heldThread(id);
      const entry = held ? await controller.getCanonicalThreadEntry(ProjectIdSchema.parse(held.projectId), WorkbenchThreadIdSchema.parse(held.threadId)) : null;
      return held && entry && entry.entryKind !== "draft" ? { threadId: held.threadId, projectId: held.projectId, title: entry.title } : null;
    },
    launchProject: choice => {
      const project = owners.projects().find(candidate => "chat" in choice ? candidate.kind === "daemon" : candidate.id === choice.projectId);
      return project ? { projectId: project.id, name: project.name, chat: project.kind === "daemon" } : null;
    },
    run: {
      answer: async (request, delegate, target) => {
        const pending = (await readEntry(target)).pendingQuestionnaire;
        if (pending?.requestKey === request.requestKey && pending.request.permission) {
          throw new Error("That is a permission request; decide it with act approve.");
        }
        await respond(target, request.requestKey, {
          answers: Object.fromEntries(Object.entries(request.answers).map(([question, answers]) => [question, { answers }])),
        }, delegate);
        return `Answered ${request.requestKey} in "${target.title}" for the user.`;
      },
      approve: async (request, delegate, target, signal) => {
        const done = `Decided ${request.requestKey} in "${target.title}" for the user: ${request.decision}.`;
        if (owners.approvals.owns(target.threadId, request.requestKey)) {
          await owners.approvals.decide({ threadId: target.threadId, requestKey: request.requestKey, decision: APPROVAL_DECISIONS[request.decision], delegate });
          return done;
        }
        const pending = (await readEntry(target)).pendingQuestionnaire;
        const permission = pending?.requestKey === request.requestKey ? pending.request.permission : undefined;
        if (!pending || !permission) {
          throw new Error(`No approval or permission request ${request.requestKey} is pending there; answer questionnaires with act answer.`);
        }
        // Letting one agent hand another standing powers stays the user's own call.
        if (permission.kind === "delegation") throw new Error("Only the user decides what another agent may do for them.");
        if (permission.kind === "network") {
          if (request.decision !== "deny") await owners.relayNetworkGrant(target.threadId, request.requestKey, signal);
          await respond(target, request.requestKey, NetworkAccessDecision.response(request.decision !== "deny"), delegate);
          return done;
        }
        const offersAlways = pending.request.questions.some(question => question.id === MCP_TOOL_REQUEST_QUESTION_ID
          && question.options?.some(option => option.label === MCP_TOOL_REQUEST_ALWAYS));
        if (request.decision === "always" && !offersAlways) throw new Error("That request does not offer Always; approve or deny it.");
        await respond(target, request.requestKey, mcpToolRequestResponse(request.decision), delegate);
        return done;
      },
      message: async (request, delegate, target) => {
        const result = await owners.threadActions.handle("thread/message/submit", {
          threadId: target.threadId, clientMessageId: randomUUID(), intent: "continue", input: [delegatedText(request.message, delegate)],
        });
        return "kind" in result && result.kind === "autoCompactDue"
          ? `"${target.title}" compacts first; the message was not sent, send it again.`
          : `Sent to "${target.title}" for the user.`;
      },
      review: async (request, delegate, target, signal) => {
        const base = { cwd: await owners.projectRoot(target.projectId), threadId: target.threadId, proposalId: request.proposalId };
        const call = async (body: object) => {
          const response = await owners.executeGitArc(body, signal);
          const text = await response.text();
          if (!response.ok) throw new Error(text.trim() || "The Git arc request failed.");
          return text;
        };
        const proposal = GitCheckpointProposalSchema.parse(JSON.parse(await call({ action: "proposalState", includeNewer: false, ...base })));
        if (request.verdict === "rescind") {
          await call({ action: "proposalRescind", ...base });
          return `Rescinded proposal ${request.proposalId} in "${target.title}" for the user.`
            + await notice(target, proposal.title, delegate, "rescind", createDelegatedProposalSubject(request.proposalId, null));
        }
        const committed = GitCheckpointProposalSchema.parse(JSON.parse(await call({
          action: "proposalCommit", ...base, includeNewer: false,
          title: request.title ?? proposal.title, description: request.description ?? proposal.description,
        })));
        return `Accepted proposal ${request.proposalId} in "${target.title}" for the user.`
          + await notice(target, committed.title, delegate, "accept", createDelegatedProposalSubject(request.proposalId, committed.committedSha));
      },
      manage: async (request, delegate, target) => {
        const did = await manage[request.operation](target);
        // Each operation names its thread where `{thread}` sits, or last.
        const sentence = (thread: string) => did.includes("{thread}") ? did.replace("{thread}", thread) : `${did} ${thread}`;
        return `${sentence(`"${target.title}"`)} for the user.` + await notice(target, `${sentence("this thread")}.`, delegate, request.operation);
      },
      launch: async (request, delegate, project) => {
        const projectId = ProjectIdSchema.parse(project.projectId);
        const caller = await owners.heldThread(delegate.threadId);
        // The project's new-thread choice, else the agent's own profile.
        const profile = await controller.readComposerProfileTarget({ kind: "new-thread", projectId })
          ?? (caller ? await controller.readComposerProfileTarget({
            kind: "thread", projectId: ProjectIdSchema.parse(caller.projectId), threadId: WorkbenchThreadIdSchema.parse(caller.threadId),
          }) : null);
        if (!profile) throw new Error(`No profile is chosen for new threads in ${project.name}.`);
        const state = await owners.launches.launch({
          launchId: randomUUID(), clientMessageId: randomUUID(), projectId, profile,
          firstInput: [delegatedText(request.message, delegate)],
        });
        const what = project.chat ? "chat" : `task in ${project.name}`;
        if (state.phase === "failed") throw new Error(`The new ${what} failed to start: ${state.reason}`);
        return "threadId" in state && state.threadId
          ? `Started a new ${what} for the user: thread ${state.threadId}.`
          : `The new ${what} is ${state.phase}; launch ${state.launchId}.`;
      },
    },
  };
}
