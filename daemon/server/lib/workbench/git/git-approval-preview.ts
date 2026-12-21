/*
 * Exports:
 * - splitCommitMessage: a commit message's title line and the description after it.
 * - approvalCommits: existing commits as a Git ask shows them, with per-file totals against each first parent.
 * - approvalTreeCommit: a commit not made yet (a tree on a base) as a Git ask shows it.
 */
import type { GitApprovalCommit } from "workbench-shared/workbench/thread/thread-permission-subject";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";

/** The subject caps what one ask may carry. */
const MAX_COMMITS = 200;
const MAX_CHANGES = 500;

export function splitCommitMessage(message: string) {
  const [title = "", ...rest] = message.replace(/\r\n/gu, "\n").trim().split("\n");
  return { title: title.trim(), description: rest.join("\n").trim() };
}

export async function approvalCommits(repository: WorkbenchGitRepository, shas: readonly string[]): Promise<GitApprovalCommit[]> {
  const shown = shas.slice(0, MAX_COMMITS);
  const batch = await repository.readCommits([...shown]);
  return await Promise.all(shown.map(async sha => {
    const commit = batch.commits.get(sha);
    if (!commit) throw new Error(batch.errors.get(sha) ?? `Unable to read commit ${sha}.`);
    const changes = await repository.buildChangeTotals(commit.parents[0] ?? null, sha, ["."]);
    return { sha, ...splitCommitMessage(commit.message), changes: changes.slice(0, MAX_CHANGES) };
  }));
}

export async function approvalTreeCommit(repository: WorkbenchGitRepository, { base, message, tree }: {
  base: string | null; message: string; tree: string;
}): Promise<GitApprovalCommit> {
  const changes = await repository.buildChangeTotals(base, tree, ["."]);
  return { sha: null, ...splitCommitMessage(message), changes: changes.slice(0, MAX_CHANGES) };
}
