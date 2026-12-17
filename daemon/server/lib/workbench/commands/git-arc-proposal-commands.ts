/*
 * Exports:
 * - WORKBENCH_GIT_ARC_PROPOSAL_COMMANDS: proposals, pending content revisions, and message-only revisions.
 */
import { z } from "workbench-shared/schema";
import { gitArcRejectionIssue } from "workbench-shared/workbench/git/git-arc-rejections";
import { preservePowerShellTrailingPaths, WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";
import { readCwdJsonFile } from "./cwd-json-file";

const text = z.string().trim().min(1);
const pathList = z.array(text);
const proposalPathsFileSchema = z.union([
  pathList,
  z.object({ paths: pathList }).strict(),
]).transform(input => Array.isArray(input) ? input : input.paths);
const proposalInput = z.object({
  /** Proposal id to revise, revive or amend; amends always name their target proposal, never bare HEAD. */
  amend: text.optional(),
  title: z.string().default(""),
  description: z.string().default(""),
  freshTitle: text.optional(),
  freshDescription: z.string().optional(),
  paths: pathList.default([]),
  pathsFile: text.optional().describe("JSON file relative to and inside the caller cwd, containing a path array or { paths }."),
  rootId: text.optional(),
}).strict().superRefine((input, context) => {
  if (input.pathsFile && input.paths.length) {
    context.addIssue({ code: "custom", message: "pathsFile cannot be combined with inline paths." });
  }
  if (!input.amend && !input.title.trim()) context.addIssue(gitArcRejectionIssue({ reason: "missingCommitTitle" }, "title is required unless amending content."));
  if (!input.amend && (input.freshTitle !== undefined || input.freshDescription !== undefined)) {
    context.addIssue(gitArcRejectionIssue({ reason: "unexpectedFreshMetadata" }, "Fresh commit metadata requires content amendment."));
  }
});

const propose = defineWorkbenchAgentCommand({
  description: "Propose claimed changes, revise a pending proposal, revive a rescinded proposal, or amend a committed proposal.",
  helpGroups: ["git-arc"], words: ["git", "arc", "propose"],
  usage: "wb git arc propose [--root <root>] [--amend <proposal-id> [--fresh-title <title>] [--fresh-description <description>]] [--title <title>] [--description <description>] [--paths-file <cwd-json> | -- <path>...]",
  inputSchema: proposalInput,
  parseCliArgs(args) {
    const values = ["--amend", "--description", "--fresh-description", "--fresh-title", "--paths-file", "--root", "--title"];
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { values }), {
      values, trailing: true,
      leadingDashValues: ["--description", "--fresh-description", "--fresh-title", "--title"],
    });
    return {
      amend: flags.optional("--amend") ?? undefined,
      title: flags.optional("--title") ?? "",
      description: flags.optional("--description") ?? "",
      freshTitle: flags.optional("--fresh-title") ?? undefined,
      freshDescription: flags.optional("--fresh-description") ?? undefined,
      rootId: flags.optional("--root") ?? undefined,
      paths: flags.trailing,
      pathsFile: flags.optional("--paths-file") ?? undefined,
    };
  },
  async buildRequest(input, context) {
    const selectedPaths = input.pathsFile
      ? await readCwdJsonFile(context.cwd, input.pathsFile, proposalPathsFileSchema, "proposal paths")
      : input.paths;
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...managedWorkbenchAgentCommandBody(context), action: "proposalCreate",
      amend: Boolean(input.amend), title: input.title, description: input.description,
      ...(input.amend ? { amendProposalId: input.amend } : {}),
      ...(input.freshTitle ? { freshTitle: input.freshTitle } : {}),
      ...(input.freshDescription !== undefined ? { freshDescription: input.freshDescription } : {}),
      ...(selectedPaths.length ? { paths: selectedPaths } : {}),
      ...(input.rootId ? { rootId: input.rootId } : {}),
    }, "git-arc-propose");
  },
});

const reword = defineWorkbenchAgentCommand({
  description: "Revise a pending or committed proposal's message without workspace content.",
  helpGroups: ["git-arc"], words: ["git", "arc", "reword"],
  usage: "wb git arc reword --proposal <id> --title <title> [--description <description>] [--root <root>]",
  inputSchema: z.object({ proposalId: text, title: text, description: z.string().default(""), rootId: text.optional() }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--proposal", "--title", "--description", "--root"], leadingDashValues: ["--title", "--description"],
    });
    return {
      proposalId: flags.required("--proposal"), title: flags.required("--title"),
      description: flags.optional("--description") ?? "", rootId: flags.optional("--root") ?? undefined,
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...managedWorkbenchAgentCommandBody(context), action: "proposalCreate",
      amend: false, amendProposalId: input.proposalId, title: input.title, description: input.description,
      ...(input.rootId ? { rootId: input.rootId } : {}),
    }, "git-arc-propose");
  },
});

export const WORKBENCH_GIT_ARC_PROPOSAL_COMMANDS = [propose, reword] as const;
