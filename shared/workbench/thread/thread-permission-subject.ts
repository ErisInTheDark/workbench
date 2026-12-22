/*
 * Exports:
 * - WorkbenchPermissionSubjectSchema/WorkbenchPermissionSubject: what one permission questionnaire asks about: an MCP tool call to
 *   allow, a server link to open, a server to connect or register, an MCP event subscription, a remote network target, or an action
 *   a personal agent takes for the user, or a Git push, commit or history rewrite; a forwarded one names the subagent it is for.
 * - GitApprovalCommitSchema/GitApprovalCommit: one commit a Git ask shows.
 * - WorkbenchPermissionSubject: namespace conforming a received subject, and keeping only what answered history may keep.
 */
import { z } from "workbench-shared/schema";

import { GitArcChangeTotalSchema } from "../git/git-arc-receipts.ts";
import { NetworkTargetSchema } from "../network/network-access.ts";
import { conformToZodSchema } from "../zod-schema-conformer.ts";
import { WorkbenchEventPresentationSchema } from "./thread-event-subscription.ts";
import { DELEGATED_ACTIONS, GIT_GATED_ACTIONS } from "./thread-grants.ts";

/** The subagent thread a forwarded request is for; absent when the asking thread asks for itself. */
const requester = z.string().min(1).optional();

/** One commit a Git ask shows, as the transcript's commit cards draw it; `sha` is null for a commit not made yet. */
export const GitApprovalCommitSchema = z.object({
  sha: z.string().min(1).nullable(), title: z.string(), description: z.string(),
  changes: z.array(GitArcChangeTotalSchema).max(500),
}).strict();
export type GitApprovalCommit = z.infer<typeof GitApprovalCommitSchema>;

export const WorkbenchPermissionSubjectSchema = z.discriminatedUnion("kind", [
  /** The MCP server tool an attempted call is about; `callArguments` is the attempted arguments JSON preview, kept only while pending. */
  z.object({
    kind: z.literal("mcpTool"), server: z.string().min(1), tool: z.string().min(1), title: z.string().nullable(), description: z.string(),
    callArguments: z.string().optional(), requester,
  }).strict(),
  /** The server link a sign-in request asks the user to open; `url` is kept only while pending. */
  z.object({
    kind: z.literal("mcpAuthorization"), server: z.string().min(1), host: z.string().min(1), url: z.string().url().optional(), requester,
  }).strict(),
  /** The server URL an agent asks to connect for its turn. */
  z.object({ kind: z.literal("mcpConnection"), server: z.string().min(1), url: z.string().url(), requester }).strict(),
  /** The cli server command line an agent asks to add for good; `project` runs from the asking thread's folder, `global` from home. */
  z.object({
    kind: z.literal("mcpRegistration"), server: z.string().min(1), commandLine: z.string().min(1), scope: z.enum(["project", "global"]),
    requester,
  }).strict(),
  /**
   * The MCP event an agent asks to subscribe its thread to, under its short title, with its canonical arguments JSON and hourly delivery limit, whether it would
   * keep the daemon awake, the filter command it would run as the thread on each batch, and the subscriber's own text delivered with
   * each batch. Workbench's own events add `presentation`: what their arguments mean, so the request draws commands, times and threads
   * instead of raw JSON.
   */
  z.object({
    kind: z.literal("mcpSubscription"), server: z.string().min(1), event: z.string().min(1), description: z.string(),
    arguments: z.string(), maxPerHour: z.number().int().positive(), keepAwake: z.literal(true).optional(),
    /** Events arriving while the user has it paused would wait for resume instead of dropping. */
    holdWhilePaused: z.literal(true).optional(),
    filter: z.string().min(1).optional(),
    deliveryDetails: z.string().min(1).optional(),
    /** The agent's short name for what the subscription is for. */
    title: z.string().min(1).optional(),
    presentation: WorkbenchEventPresentationSchema.optional(),
    requester,
  }).strict(),
  /** The remote thread, folder or feedback source a network prompt asks to reach. */
  z.object({ kind: z.literal("network"), target: NetworkTargetSchema, requester }).strict(),
  /**
   * One action a personal agent asks to take for the user: what it will do (`detail`), on which thread (`targetTitle`) or project.
   * Always grants the asking thread that action until revoked.
   */
  z.object({
    kind: z.literal("delegation"), action: z.enum(DELEGATED_ACTIONS), detail: z.string().min(1),
    targetThreadId: z.string().min(1).optional(), targetTitle: z.string().optional(), requester,
  }).strict(),
  /**
   * One gated Git action an agent asks to take: `summary` says where in a line (`branch -> target`, the branch committed to, or
   * the rewrite); `commits` are those it publishes, the one it creates, or a rewrite's result, with `commitTotal` counting them
   * when more exist than listed; `replaced` the commits a rewrite replaces; `push` whether a push creates its remote branch or
   * makes it the upstream. Always grants the asking thread that action.
   */
  z.object({
    kind: z.literal("git"), action: z.enum(GIT_GATED_ACTIONS), summary: z.string().min(1),
    commits: z.array(GitApprovalCommitSchema).max(200),
    commitTotal: z.number().int().nonnegative().optional(),
    replaced: z.array(GitApprovalCommitSchema).max(200).default([]),
    push: z.object({ createsBranch: z.literal(true).optional(), setsUpstream: z.literal(true).optional() }).strict().optional(),
    requester,
  }).strict(),
]);
export type WorkbenchPermissionSubject = z.infer<typeof WorkbenchPermissionSubjectSchema>;

export namespace WorkbenchPermissionSubject {
  /** A received or stored subject (object or JSON text) with unknown or broken fields dropped, or null when nothing conforms. */
  export function read(value: unknown): WorkbenchPermissionSubject | null {
    if (value === null || value === undefined || value === "") return null;
    let parsed: unknown = value;
    if (typeof value === "string") {
      try {
        parsed = JSON.parse(value);
      } catch {
        return null;
      }
    }
    const conformed = conformToZodSchema(WorkbenchPermissionSubjectSchema, parsed);
    return conformed.success ? conformed.data : null;
  }

  /** What answered history keeps: a sign-in link and attempted arguments are one-time, so only the server, tool and host stay. */
  export function answered(subject: WorkbenchPermissionSubject): WorkbenchPermissionSubject {
    if (subject.kind === "mcpAuthorization" && subject.url !== undefined) {
      const { url: _oneTime, ...kept } = subject;
      return kept;
    }
    if (subject.kind === "mcpTool" && subject.callArguments !== undefined) {
      const { callArguments: _arguments, ...kept } = subject;
      return kept;
    }
    return subject;
  }
}
