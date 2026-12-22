/*
 * Exports:
 * - parseMergeTreeOutput: one `git merge-tree --write-tree --name-only --messages -z` run's output as a merge result.
 * - default GitMergeTreeSession: rename-free three-way tree merges answered one at a time by one long-lived
 *   `git merge-tree --stdin` process, so a chain of dependent merges costs one spawn instead of one each; refuses Git
 *   older than GIT_MINIMUM_VERSION, which never flushes its answers and would deadlock.
 * Both read the same record: the merged tree, conflicted paths, then (count, paths, type, message) messages, each list
 * ended by an empty field; stdin records also lead with a clean (1) or conflicted (0) status.
 */
import { StringDecoder } from "node:string_decoder";
import { GitVersion } from "workbench-shared/workbench/git/git-runtime";

import { gitProcesses, type GitProcessSession } from "./GitProcessHost";
import type { GitWorktreeMergeResult } from "./WorkbenchGitRepository";

const TREE_PATTERN = /^[a-f0-9]{40,64}$/iu;
const SUPPORTED_CONFLICTS = new Set(["CONFLICT (content)", "CONFLICT (contents)", "CONFLICT (add/add)"]);

export interface GitMergeTreeOptions {
  /** Resolves overlapping text hunks to the current side while still taking the other side's other hunks. */
  favorCurrent?: boolean;
  /** False merges each path on its own, without file or directory rename detection. */
  renames?: boolean;
}

/** `merge-tree` arguments for these options; `--stdin` sessions add their flag. */
export function mergeTreeArgs({ favorCurrent = false, renames = true }: GitMergeTreeOptions) {
  return ["merge-tree", "--write-tree", "--name-only", "--messages", "-z", ...favorCurrent ? ["-Xours"] : [], ...renames ? [] : ["-Xno-renames"]];
}

/** The conflicts of one record whose tree sits just before `start`; null when `fields` end before the record does. */
function readConflicts(fields: readonly string[], start: number) {
  let index = start;
  const conflictedPaths: string[] = [];
  while (index < fields.length && fields[index]) conflictedPaths.push(fields[index++]!);
  if (index >= fields.length) return null;
  index += 1;
  const conflictTypes: string[] = [];
  while (index < fields.length) {
    const count = fields[index]!;
    if (!count) return { conflictTypes, conflictedPaths, end: index + 1 };
    const pathCount = Number(count);
    if (!Number.isSafeInteger(pathCount) || pathCount < 0) throw new Error("Git returned invalid merge conflict metadata.");
    if (index + pathCount + 3 > fields.length) return null;
    const conflictType = fields[index + pathCount + 1]!;
    const message = fields[index + pathCount + 2]!;
    if (conflictType.startsWith("CONFLICT")) conflictTypes.push(conflictType);
    if (message.includes("Cannot merge binary files:")) conflictTypes.push("CONFLICT (binary)");
    index += pathCount + 3;
  }
  return null;
}

function mergeResult(tree: string, clean: boolean, conflicts: { conflictTypes: string[]; conflictedPaths: string[] }): GitWorktreeMergeResult {
  if (!TREE_PATTERN.test(tree)) throw new Error("Git did not return a merged worktree tree.");
  if (clean) return { conflictedPaths: [], tree, unsupportedConflictTypes: [] };
  return {
    conflictedPaths: [...new Set(conflicts.conflictedPaths)].sort((left, right) => left.localeCompare(right)),
    tree,
    unsupportedConflictTypes: [...new Set(conflicts.conflictTypes.filter(type => !SUPPORTED_CONFLICTS.has(type)))].sort(),
  };
}

export function parseMergeTreeOutput(stdout: string, clean: boolean): GitWorktreeMergeResult {
  const fields = stdout.split("\0");
  const tree = fields[0]?.trim() ?? "";
  if (clean) return mergeResult(tree, true, { conflictTypes: [], conflictedPaths: [] });
  // A run's output ends with the stream, so a record missing its closing empty fields is still complete.
  const conflicts = readConflicts([...fields, "", ""], 1);
  if (!conflicts) throw new Error("Git returned invalid merge conflict metadata.");
  return mergeResult(tree, false, conflicts);
}

/** Set once the installed Git proved supported; an upgrade never makes it outdated, so only an outdated Git is checked again. */
let supportedGit = false;

export default class GitMergeTreeSession {
  /** Rechecks an outdated Git each time, so an upgrade takes effect on the next session without a reload. */
  static async open(root: string, env: NodeJS.ProcessEnv, options: GitMergeTreeOptions) {
    if (!supportedGit) {
      const version = GitVersion.parse(await gitProcesses.runText({ args: ["version"], cwd: root, env })) ?? "of unknown version";
      if (!GitVersion.supported(version)) {
        throw new Error(`Git ${version} is outdated; some features won't work until it is upgraded in Settings > Agents > Capabilities.`);
      }
      supportedGit = true;
    }
    return new GitMergeTreeSession(await gitProcesses.open({ args: [...mergeTreeArgs(options), "--stdin"], cwd: root, env }));
  }

  readonly #decoder = new StringDecoder("utf8");
  /** Complete fields read but not yet consumed, and the unterminated tail of the last chunk. */
  #fields: string[] = [];
  #partial = "";
  /** Requests answer in order, so each waits for the one before it. */
  #turn: Promise<unknown> = Promise.resolve();

  private constructor(private readonly session: GitProcessSession) {}

  /** Merges `theirs` into `ours` from `base`, all full tree ids. */
  merge(base: string, ours: string, theirs: string): Promise<GitWorktreeMergeResult> {
    const answer = this.#turn.then(async () => {
      this.session.write(`${base} -- ${ours} ${theirs}\n`);
      while (true) {
        const record = this.#takeRecord();
        if (record) return record;
        const chunk = await this.session.read();
        if (!chunk) throw new Error("git merge-tree ended before answering a merge.");
        const fields = (this.#partial + this.#decoder.write(chunk)).split("\0");
        this.#partial = fields.pop()!;
        this.#fields.push(...fields);
      }
    });
    this.#turn = answer.catch(() => {});
    return answer;
  }

  async close() {
    await this.#turn;
    await this.session.close();
  }

  #takeRecord() {
    const [status, tree] = this.#fields;
    if (tree === undefined) return null;
    if (status !== "0" && status !== "1") throw new Error("git merge-tree returned an unexpected merge status.");
    const conflicts = readConflicts(this.#fields, 2);
    if (!conflicts) return null;
    this.#fields = this.#fields.slice(conflicts.end);
    return mergeResult(tree, status === "1", conflicts);
  }
}
