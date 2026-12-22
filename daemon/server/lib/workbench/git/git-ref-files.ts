/*
 * Exports:
 * - GitRefState: what a ref name holds: an object id, nothing, or a file Git could not read as a ref (torn).
 * - isGitRefName: whether a name is one the ref reader resolves (HEAD-style pseudorefs and `refs/...`).
 * - default readGitRef: resolve a ref name to its object id, following symbolic refs, without spawning Git for the
 *   files backend.
 * - readGitSymbolicRef: the ref a symbolic ref such as HEAD names, or null when it is detached or absent.
 * - gitRefFiles/readPackedGitRefs: where the files backend keeps a ref and its reflog, and the packed refs, for writers.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { gitProcesses, GitProcessError } from "./GitProcessHost";
import type { GitRepositoryFacts } from "./git-repository-facts";

export type GitRefState = { kind: "value"; id: string } | { kind: "absent" } | { kind: "torn" };
type LooseRef = GitRefState | { kind: "symbolic"; target: string };

/** Git gives up on symbolic ref chains deeper than this. */
const SYMBOLIC_DEPTH = 5;
const PSEUDOREF = /^[A-Z][A-Z_]*$/u;
/** Refs each worktree keeps in its own Git dir; Git never packs them into the shared `packed-refs`. */
const PER_WORKTREE = /^(?:[A-Z][A-Z_]*|refs\/(?:worktree|bisect|rewritten)\/.+)$/u;
const REF_COMPONENT = /^(?!\.)(?!.*\.lock$)(?!.*\.\.)[^\0-\x20\x7f~^:?*[\\]+$/u;

interface PackedRefs { stamp: string; refs: Map<string, string> }
const packedRefFiles = new Map<string, PackedRefs>();

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export function isGitRefName(name: string) {
  if (PSEUDOREF.test(name)) return true;
  if (!name.startsWith("refs/")) return false;
  const components = name.split("/");
  return components.length > 1 && components.every(component => REF_COMPONENT.test(component));
}

async function readLoose(file: string, idLength: number): Promise<LooseRef> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    // A directory where a ref would be (refs/heads for "refs/heads") is no ref either.
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(String(errorCode(error)))) return { kind: "absent" };
    throw error;
  }
  if (text.startsWith("ref:")) {
    const target = text.slice(4).trim();
    return isGitRefName(target) ? { kind: "symbolic", target } : { kind: "torn" };
  }
  const id = new RegExp(`^([0-9a-f]{${idLength}})(?:\\s|$)`, "u").exec(text)?.[1];
  return id ? { kind: "value", id } : { kind: "torn" };
}

/** Parsed once per file version; Git replaces `packed-refs` by rename, so a changed stat means new contents. */
async function packedRefs(commonDirectory: string, idLength: number) {
  const file = path.join(commonDirectory, "packed-refs");
  let stamp: string;
  try {
    const stat = await fs.stat(file, { bigint: true });
    stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return new Map<string, string>();
    throw error;
  }
  const cached = packedRefFiles.get(file);
  if (cached?.stamp === stamp) return cached.refs;
  const refs = new Map<string, string>();
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return refs;
    throw error;
  }
  for (const line of text.split("\n")) {
    if (line.length < idLength + 2 || line[idLength] !== " " || line.startsWith("#") || line.startsWith("^")) continue;
    refs.set(line.slice(idLength + 1).trimEnd(), line.slice(0, idLength));
  }
  packedRefFiles.set(file, { stamp, refs });
  return refs;
}

function refDirectory(facts: GitRepositoryFacts, name: string) {
  return PER_WORKTREE.test(name) ? facts.gitDirectory : facts.commonDirectory;
}

/** The files backend's loose file for a ref, and the directory its reflog would live under. */
export function gitRefFiles(facts: GitRepositoryFacts, name: string) {
  const directory = refDirectory(facts, name);
  return { loose: path.join(directory, name), reflog: path.join(directory, "logs", name), refsRoot: path.join(directory, "refs") };
}

/** Refs in the shared `packed-refs`, by name. */
export async function readPackedGitRefs(facts: GitRepositoryFacts): Promise<ReadonlyMap<string, string>> {
  return await packedRefs(facts.commonDirectory, facts.idLength);
}

async function runGit(facts: GitRepositoryFacts, args: string[]) {
  try {
    return (await gitProcesses.runText({
      args: [`--git-dir=${facts.gitDirectory}`, ...args], answerExitCodes: [1], cwd: facts.gitDirectory,
    })).trim() || null;
  } catch (error) {
    if (error instanceof GitProcessError && error.code === 1) return null;
    throw error;
  }
}

export default async function readGitRef(facts: GitRepositoryFacts, name: string): Promise<GitRefState> {
  if (!isGitRefName(name)) throw new Error(`Invalid Git ref name ${JSON.stringify(name)}.`);
  if (facts.refFormat === "reftable") {
    // Reftable is a binary format Git owns; only these repositories pay a spawn per ref.
    const id = await runGit(facts, ["rev-parse", "--verify", "--quiet", "--end-of-options", name]);
    return id ? { kind: "value", id } : { kind: "absent" };
  }
  let current = name;
  for (let depth = 0; depth <= SYMBOLIC_DEPTH; depth += 1) {
    const loose = await readLoose(path.join(refDirectory(facts, current), current), facts.idLength);
    if (loose.kind === "symbolic") {
      current = loose.target;
      continue;
    }
    if (loose.kind !== "absent") return loose;
    // Loose refs win; pack-refs writes `packed-refs` before removing a loose copy, so reading loose first never misses one.
    const packed = PER_WORKTREE.test(current) && facts.gitDirectory !== facts.commonDirectory
      ? undefined : (await packedRefs(facts.commonDirectory, facts.idLength)).get(current);
    return packed ? { kind: "value", id: packed } : { kind: "absent" };
  }
  return { kind: "torn" };
}

export async function readGitSymbolicRef(facts: GitRepositoryFacts, name: string): Promise<string | null> {
  if (!isGitRefName(name)) throw new Error(`Invalid Git ref name ${JSON.stringify(name)}.`);
  if (facts.refFormat === "reftable") return await runGit(facts, ["symbolic-ref", "-q", name]);
  const loose = await readLoose(path.join(refDirectory(facts, name), name), facts.idLength);
  return loose.kind === "symbolic" ? loose.target : null;
}
