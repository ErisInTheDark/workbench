/*
 * Exports:
 * - CoordinationVerb/CoordinationTarget: what a coordination item did, and to whom.
 * - readCoordinationTargets: every agent one item coordinated with, and how.
 * - CoordinationHistory/getCoordinationHistories: per agent, what the items did to it, first-seen order; a name and the
 *   thread id it resolves to are one agent.
 * - CoordinationMarker/getCoordinationLifecyclePath: an agent's lifecycle within those items: created, ended (a settle
 *   wins over a stop), or created then ended.
 * - isCoordinationReplyIn: whether an incoming agent message answers an agent the items already coordinated with.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readWorkbenchAgentMessageItem, type WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import { resolveWorkbenchSubagentCommandTargets, type WorkbenchSubagentResolutionScope } from "../../../workbench/thread/thread-subagents";
import {
  readThreadSubagentCoordinationCreate,
  readThreadSubagentCoordinationOutgoingMessage,
  readThreadSubagentCoordinationTargetAction,
  readThreadSubagentCoordinationWait,
} from "./thread-subagent-coordination";

export type CoordinationVerb = "created" | "coordinated" | "stopped" | "settled";
export interface CoordinationTarget { kind: "id" | "name" | "parent"; value: string | null }

/** Messages each way and waits are all coordinating; a settling stop reads as a settle. */
export function readCoordinationTargets(item: ThreadItem): Array<{ target: CoordinationTarget; verb: CoordinationVerb }> {
  const create = readThreadSubagentCoordinationCreate(item);
  if (create) return [{ target: { kind: "name", value: create.name }, verb: "created" }];
  const message = readThreadSubagentCoordinationOutgoingMessage(item);
  if (message) {
    return [{ target: { kind: message.target.kind === "thread" ? "id" : message.target.kind, value: message.target.value }, verb: "coordinated" }];
  }
  const wait = readThreadSubagentCoordinationWait(item);
  if (wait) return wait.targets.map(target => ({ target, verb: "coordinated" }));
  const action = readThreadSubagentCoordinationTargetAction(item);
  if (action) return action.targets.map(target => ({ target, verb: action.action === "settle" ? "settled" : "stopped" }));
  const incoming = readWorkbenchAgentMessageItem(item);
  return incoming ? [{ target: { kind: "id", value: incoming.senderThreadId }, verb: "coordinated" }] : [];
}

export interface CoordinationHistory {
  key: string;
  target: CoordinationTarget;
  verbs: Set<CoordinationVerb>;
}

function targetKey(target: CoordinationTarget, scope: WorkbenchSubagentResolutionScope) {
  if (target.kind === "parent" || !target.value) return "parent";
  const resolved = resolveWorkbenchSubagentCommandTargets(scope, [{ kind: target.kind, value: target.value }])[0];
  return resolved?.threadId ?? `${target.kind}:${target.value}`;
}

export function getCoordinationHistories(items: readonly ThreadItem[], scope: WorkbenchSubagentResolutionScope): CoordinationHistory[] {
  const histories = new Map<string, CoordinationHistory>();
  for (const item of items) {
    for (const { target, verb } of readCoordinationTargets(item)) {
      const key = targetKey(target, scope);
      const history = histories.get(key) ?? { key, target, verbs: new Set<CoordinationVerb>() };
      history.verbs.add(verb);
      histories.set(key, history);
    }
  }
  return [...histories.values()];
}

export type CoordinationMarker = "created" | "then" | "stopped" | "settled";

/** Created, ended, or created then ended; an agent only coordinated with has no path. A settle supersedes a stop. */
export function getCoordinationLifecyclePath(verbs: ReadonlySet<CoordinationVerb>): CoordinationMarker[] {
  const ending = verbs.has("settled") ? "settled" : verbs.has("stopped") ? "stopped" : null;
  if (verbs.has("created")) return ending ? ["created", "then", ending] : ["created"];
  return ending ? [ending] : [];
}

function sameName(left: string, right: string) {
  return left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;
}

/**
 * A reply belongs with the coordination that prompted it: the items already reached its sender, by thread id or by the
 * name the sender signs with. MCP server events answer nobody.
 */
export function isCoordinationReplyIn(message: WorkbenchAgentMessage, items: readonly ThreadItem[]) {
  if (message.senderServer) return false;
  return items.some(item => readCoordinationTargets(item).some(({ target }) => target.value !== null && (target.kind === "id"
    ? target.value === message.senderThreadId
    : target.kind === "name" && sameName(target.value, message.senderName))));
}
