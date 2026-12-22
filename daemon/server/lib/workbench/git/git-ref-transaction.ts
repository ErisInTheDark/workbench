/*
 * Exports:
 * - GitRefTransactionChange: one ref's new value (null deletes it) and the value it must replace (null: absent,
 *   undefined: anything).
 * - default commitGitRefTransaction: apply a transaction over Workbench's own refs in-process through Git's lock-file
 *   protocol, or return false, leaving every ref as it was, wherever only Git can apply it exactly.
 */
import fs from "node:fs/promises";
import path from "node:path";

import GitObjectReadSession from "./GitObjectReadSession";
import { gitConfigValues } from "./git-default-identity";
import readGitRef, { gitRefFiles, isGitRefName, readGitSymbolicRef, readPackedGitRefs } from "./git-ref-files";
import type { GitRepositoryFacts } from "./git-repository-facts";

export interface GitRefTransactionChange {
  newValue: string | null;
  oldValue?: string | null;
  ref: string;
}

/** Refs only Workbench writes: Git keeps no reflog for them unless told to, and they are never symbolic. */
const WORKBENCH_REFS = /^refs\/(?:worktree\/)?workbench\//u;
/** Errors meaning Git's own handling (lock retries, emptying folders in the way, its exact message) must decide. */
const GIT_DECIDES = new Set(["EACCES", "EBUSY", "EEXIST", "EISDIR", "ENOTDIR", "EPERM"]);
/** Windows refuses to replace a file a reader still holds open; Git for Windows retries the same way. */
const RENAME_ATTEMPTS = 10;
const RENAME_BACKOFF_MS = 10;

interface Held { change: GitRefTransactionChange; lock: string; loose: string; refsRoot: string }

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? String(error.code) : "";
}

async function present(file: string) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

/** Anything a ref update must also tell: reflogs, hooks, branch refs, packed deletes, refs nested in each other. */
async function needsGit(root: string, env: NodeJS.ProcessEnv, facts: GitRepositoryFacts, changes: readonly GitRefTransactionChange[]) {
  const names = changes.map(({ ref }) => ref);
  if (new Set(names).size !== names.length || names.some(name => !isGitRefName(name) || !WORKBENCH_REFS.test(name))) return true;
  const config = await gitConfigValues(root, env);
  if (!config || config.get("core.logallrefupdates")?.toLowerCase() === "always") return true;
  const hooksPath = config.get("core.hookspath");
  if (hooksPath?.startsWith("~")) return true;
  const hooks = hooksPath ? path.resolve(root, hooksPath) : path.join(facts.commonDirectory, "hooks");
  if (await present(path.join(hooks, "reference-transaction"))) return true;
  const packed = [...(await readPackedGitRefs(facts)).keys()];
  for (const change of changes) {
    if (await present(gitRefFiles(facts, change.ref).reflog)) return true;
    if (change.newValue === null && packed.includes(change.ref)) return true;
    if (packed.some(name => name.startsWith(`${change.ref}/`) || change.ref.startsWith(`${name}/`))) return true;
    if (await readGitSymbolicRef(facts, change.ref)) return true;
  }
  const written = changes.flatMap(({ newValue }) => newValue === null ? [] : [newValue]);
  const objects = written.length ? await GitObjectReadSession.read(root, written, "info") : [];
  return objects.some(object => !object);
}

async function lockRef(facts: GitRepositoryFacts, change: GitRefTransactionChange): Promise<Held | null> {
  const { loose, refsRoot } = gitRefFiles(facts, change.ref);
  const lock = `${loose}.lock`;
  try {
    await fs.mkdir(path.dirname(loose), { recursive: true });
    const handle = await fs.open(lock, "wx");
    try {
      if (change.newValue !== null) await handle.writeFile(`${change.newValue}\n`);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (GIT_DECIDES.has(errorCode(error))) return null;
    throw error;
  }
  return { change, lock, loose, refsRoot };
}

async function holdsExpected(facts: GitRepositoryFacts, { change, loose }: Held) {
  if ((await fs.lstat(loose).catch(() => null))?.isDirectory()) return false;
  if (change.oldValue === undefined) return true;
  const current = await readGitRef(facts, change.ref);
  return change.oldValue === null ? current.kind === "absent" : current.kind === "value" && current.id === change.oldValue;
}

async function renameIntoPlace(lock: string, loose: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(lock, loose);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS || !GIT_DECIDES.has(errorCode(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt * RENAME_BACKOFF_MS));
    }
  }
}

/** Git leaves no empty folders behind a deleted ref, so later refs named like those folders still fit. */
async function removeEmptyFolders(loose: string, refsRoot: string) {
  for (let folder = path.dirname(loose); folder.length > refsRoot.length && folder.startsWith(refsRoot); folder = path.dirname(folder)) {
    try {
      await fs.rmdir(folder);
    } catch {
      return;
    }
  }
}

/**
 * Locks every ref in name order, verifies each still holds its expected value, then renames the locks into place, as
 * `git update-ref --stdin` does. Anything Git would handle differently, including a contended lock or a stale expected
 * value (whose rejection Git reports), returns false before any ref changes.
 */
export default async function commitGitRefTransaction(
  root: string,
  env: NodeJS.ProcessEnv,
  facts: GitRepositoryFacts,
  changes: readonly GitRefTransactionChange[],
) {
  if (facts.refFormat !== "files" || await needsGit(root, env, facts, changes)) return false;
  const held: Held[] = [];
  let committed = 0;
  try {
    for (const change of [...changes].sort((left, right) => left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0)) {
      const lock = await lockRef(facts, change);
      if (!lock) return false;
      held.push(lock);
      if (!await holdsExpected(facts, lock)) return false;
    }
    for (const { change, lock, loose, refsRoot } of held) {
      if (change.newValue === null) {
        await fs.rm(loose, { force: true });
        await fs.rm(lock, { force: true });
        await removeEmptyFolders(loose, refsRoot);
      } else if (committed === 0) {
        // Before anything is committed, a refused rename still hands the whole transaction to Git.
        try {
          await fs.rename(lock, loose);
        } catch (error) {
          if (GIT_DECIDES.has(errorCode(error))) return false;
          throw error;
        }
      } else {
        await renameIntoPlace(lock, loose);
      }
      committed += 1;
    }
    return true;
  } finally {
    await Promise.all(held.slice(committed).map(async ({ lock }) => await fs.rm(lock, { force: true })));
  }
}
