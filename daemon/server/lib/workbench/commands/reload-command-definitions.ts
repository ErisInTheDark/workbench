/*
 * Exports:
 * - WorkbenchReloadOwnershipRequestSchema/WorkbenchReloadOwnershipRequest: the daemon's reload ownership query, by claims, paths or scope.
 * - createWorkbenchReloadCommands: build hidden user-owned reload and dirt CLI contracts from the live dirt catalog.
 */
import path from "node:path";

import { z } from "workbench-shared/schema";

import type { DaemonReloadScope } from "workbench-shared/types";
import {
  expandDaemonReloadScopes,
  type DaemonReloadScopeDescriptor,
  resolveDaemonReloadSelections,
} from "workbench-shared/workbench/daemon-reload";
import {
  defineWorkbenchAgentCommand, getWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand,
} from "./workbench-agent-command-definition";

type ReloadAccess = DaemonReloadScopeDescriptor["access"];

const MAX_OWNERSHIP_PATHS = 500;

/** `paths` are absolute; the daemon reads them against the checkout it runs from. */
export const WorkbenchReloadOwnershipRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("claimed"), cwd: z.string().min(1), threadId: z.string().min(1) }).strict(),
  z.object({ action: z.literal("paths"), paths: z.array(z.string().min(1)).min(1).max(MAX_OWNERSHIP_PATHS) }).strict(),
  z.object({ action: z.literal("owns"), scope: z.string().min(1) }).strict(),
]);
export type WorkbenchReloadOwnershipRequest = z.infer<typeof WorkbenchReloadOwnershipRequestSchema>;

const dirtInput = z.object({
  claimed: z.boolean().optional(),
  owns: z.string().min(1).optional(),
  paths: z.array(z.string().min(1)).min(1).max(MAX_OWNERSHIP_PATHS).optional(),
}).strict();

function parseDirtCliArgs(args: string[]) {
  const paths: string[] = [];
  let claimed = false;
  let owns: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--") {
      paths.push(...args.slice(index + 1));
      break;
    }
    if (argument === "--claimed") claimed = true;
    else if (argument === "--owns") {
      owns = args[index + 1];
      if (!owns || owns.startsWith("--")) throw new Error("--owns needs a scope.");
      index += 1;
    } else if (argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    else paths.push(argument);
  }
  return { ...(claimed ? { claimed } : {}), ...(owns ? { owns } : {}), ...(paths.length ? { paths } : {}) };
}

function buildReloadRequest(input: { all?: boolean; scopes?: readonly DaemonReloadScope[]; unsafe?: boolean }) {
  return {
    ...postWorkbenchAgentCommand("/api/daemon/reload", {
      ...(input.all ? { all: true } : {}),
      ...(input.scopes?.length ? { scopes: [...input.scopes] } : {}),
      ...(input.unsafe ? { unsafe: true } : {}),
    }, "daemon-reload"),
    waitForReload: true,
  } as const;
}

function parseReloadCliSelections(args: string[]) {
  const selections: string[] = [];
  let all = false;
  let hard = false;
  let unsafe = false;
  for (const argument of args) {
    if (!argument.startsWith("--") || argument === "--") throw new Error(`Unexpected argument: ${argument}`);
    if (argument === "--hard") hard = true;
    else if (argument === "--all") all = true;
    else if (argument === "--unsafe") unsafe = true;
    else if (argument === "--server:process") throw new Error("server:process is only available through --hard.");
    else selections.push(argument.slice(2));
  }
  return { all, hard, selections, unsafe };
}

export function createWorkbenchReloadCommands(catalog: readonly DaemonReloadScopeDescriptor[], access: ReloadAccess) {
  const allowedScopeValues = catalog
    .filter((entry) => access === "operator" || entry.access !== "operator" || entry.scope === "server:process")
    .map((entry) => entry.scope);
  const scopeSchema = allowedScopeValues.length
    ? z.enum(allowedScopeValues as [string, ...string[]])
    : z.string().refine(() => false, "No reload scopes are available.");
  const reloadInput = z.object({
    all: z.boolean().optional(),
    scopes: z.array(scopeSchema).max(64).optional(),
    unsafe: z.boolean().optional(),
  }).strict();
  const reload = defineWorkbenchAgentCommand({
    description: "Reload selected Workbench runtime scopes with user permission.",
    helpGroups: ["reload"],
    mcpDeferred: true,
    hideFromRootHelp: true,
    inputSchema: reloadInput,
    usage: "wb reload [--all [--unsafe] | --<scope> ... | --hard]",
    words: ["reload"],
    parseCliArgs(args) {
      const parsed = parseReloadCliSelections(args);
      if (parsed.hard) {
        if (args.length !== 1) throw new Error("--hard must be requested by itself.");
        return { scopes: ["server:process"] };
      }
      if (parsed.unsafe && !parsed.all) throw new Error("--unsafe is only available with --all.");
      const scopes = parsed.selections.length ? expandDaemonReloadScopes(parsed.selections) : undefined;
      resolveDaemonReloadSelections({ all: parsed.all, scopes, unsafe: parsed.unsafe }, catalog, access);
      return { ...(parsed.all ? { all: true } : {}), ...(scopes?.length ? { scopes } : {}), ...(parsed.unsafe ? { unsafe: true } : {}) };
    },
    buildRequest(input) { return buildReloadRequest(input); },
  });
  const dirt = defineWorkbenchAgentCommand({
    description: "List reload scopes and Go sidecar rebuilds the workspace's current changes need, or that claimed or given files would need once edited, or the files one scope owns.",
    cliOpen: true,
    effects: { idempotent: true, readOnly: true },
    helpGroups: [],
    mcpDeferred: true,
    audience: { rootOnly: true },
    inputSchema: dirtInput,
    usage: "wb dirt [--claimed | --owns <scope> | [--] <path>...]",
    words: ["dirt"],
    parseCliArgs: parseDirtCliArgs,
    buildRequest(input, context) {
      if ([input.claimed, input.owns, input.paths].filter(Boolean).length > 1) throw new Error("Use only one of --claimed, --owns or paths.");
      if (input.claimed) {
        return postWorkbenchAgentCommand("/api/daemon/dirt/owners", { action: "claimed", ...managedWorkbenchAgentCommandBody(context) }, "reload-ownership");
      }
      if (input.owns) return postWorkbenchAgentCommand("/api/daemon/dirt/owners", { action: "owns", scope: input.owns }, "reload-ownership");
      if (input.paths) {
        const paths = input.paths.map(sourcePath => path.resolve(context.cwd, sourcePath));
        return postWorkbenchAgentCommand("/api/daemon/dirt/owners", { action: "paths", paths }, "reload-ownership");
      }
      return getWorkbenchAgentCommand("/api/daemon/dirt", "reload-dirt");
    },
  });
  return [reload, dirt] as const;
}
