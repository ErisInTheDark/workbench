/*
 * Exports:
 * - GitRepositoryFacts: where a repository's own Git dir, common dir and object store live, and its hash and ref formats.
 * - default gitRepositoryFacts: one `rev-parse` per repository root per process, shared by every in-process Git reader
 *   and writer.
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

async function resolveFacts(root: string): Promise<GitRepositoryFacts> {
  const stdout = await gitProcesses.runText({
    args: [
      "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--git-path", "objects",
      "--show-object-format", "--show-ref-format",
    ],
    cwd: root,
    env: { ...process.env, ...machineGitEnvironment(root) },
  });
  const [gitDirectory = "", commonDirectory = "", objects = "", format = "", refFormat = ""] = stdout.split(/\r?\n/u).map(line => line.trim());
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

export default function gitRepositoryFacts(root: string): Promise<GitRepositoryFacts> {
  let facts = known.get(root);
  if (!facts) {
    facts = resolveFacts(root);
    known.set(root, facts);
    facts.catch(() => { if (known.get(root) === facts) known.delete(root); });
  }
  return facts;
}
