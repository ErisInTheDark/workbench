/*
 * Exports:
 * - GitRepositoryFacts: where a repository's own Git dir, common dir and object store live, and its hash and ref formats.
 * - default gitRepositoryFacts: one `rev-parse` per repository root per process, shared by every in-process Git reader
 *   and writer.
 * - resolveGitRepositoryRoot: a directory's worktree root, learning that root's facts in the same `rev-parse`.
 */
import path from "node:path";

import { gitProcesses } from "./GitProcessHost";
import { machineGitEnvironment } from "./machine-git-worktrees";

export interface GitRepositoryFacts {
  /** This worktree's own Git dir, holding HEAD and per-worktree refs; the common dir for the main worktree. */
  gitDirectory: string;
  commonDirectory: string;
  objectsDirectory: string;
  format: "sha1" | "sha256";
  idLength: 40 | 64;
  refFormat: "files" | "reftable";
}

// Per-process: a repository's directories and formats never change while it exists.
const known = new Map<string, Promise<GitRepositoryFacts>>();

const FACT_ARGS = [
  "--path-format=absolute", "--git-dir", "--git-common-dir", "--git-path", "objects", "--show-object-format", "--show-ref-format",
];

function parseFacts(root: string, lines: readonly string[]): GitRepositoryFacts {
  const [gitDirectory = "", commonDirectory = "", objects = "", format = "", refFormat = ""] = lines;
  if (!gitDirectory || !commonDirectory || !objects || (format !== "sha1" && format !== "sha256")) {
    throw new Error(`Unsupported Git repository at ${root} (${format || "unknown format"}).`);
  }
  return {
    gitDirectory: path.resolve(root, gitDirectory),
    commonDirectory: path.resolve(root, commonDirectory),
    objectsDirectory: path.resolve(root, objects),
    format,
    idLength: format === "sha1" ? 40 : 64,
    // Git before 2.45 echoes the unknown flag back; it also predates reftable, so its refs are files.
    refFormat: refFormat === "reftable" ? "reftable" : "files",
  };
}

async function revParse(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  const stdout = await gitProcesses.runText({ args: ["rev-parse", ...args], cwd, env });
  return stdout.split(/\r?\n/u).map(line => line.trim());
}

/** A failed lookup is forgotten, so the next caller retries. */
function remember(root: string, facts: Promise<GitRepositoryFacts>) {
  known.set(root, facts);
  facts.catch(() => { if (known.get(root) === facts) known.delete(root); });
  return facts;
}

export default function gitRepositoryFacts(root: string): Promise<GitRepositoryFacts> {
  return known.get(root) ?? remember(root, (async () => parseFacts(
    root,
    await revParse(root, FACT_ARGS, { ...process.env, ...machineGitEnvironment(root) }),
  ))());
}

/**
 * `cwd`'s worktree root. When `isRoot` accepts it (`cwd` is the root itself, so both lookups see one environment), the
 * same `rev-parse` records its facts: opening a repository and reading it in-process costs one Git process, not two.
 */
export async function resolveGitRepositoryRoot(cwd: string, env: NodeJS.ProcessEnv, isRoot: (root: string) => boolean) {
  const [top = "", ...facts] = await revParse(cwd, ["--show-toplevel", ...FACT_ARGS], env);
  if (!top) throw new Error("Unable to find Git repository root.");
  const root = path.resolve(top);
  if (isRoot(root) && !known.has(root)) void remember(root, (async () => parseFacts(root, facts))());
  return root;
}
