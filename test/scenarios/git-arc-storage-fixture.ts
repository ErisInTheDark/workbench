/*
 * Exports:
 * - GitArcRehearsalRepository: one real checkout with provider-keyed arc storage, copied into the scenario.
 * - planGitArcRehearsal: the copied database's catalogued checkouts that still hold provider-keyed arc refs.
 * - materializeGitArcRehearsal: copy those checkouts to their isolated locations, refs included, without writing the originals.
 * - readGitArcStorage: a checkout's arc refs and registry contents.
 * - gitArcOwnerOracle: which thread owns a provider-keyed arc owner at a checkout, from the database alone.
 * - verifyGitArcConversion: check one converted checkout lost nothing and kept every registry row.
 * - rehearseMachineGitConversion: convert copies of the real machine Git dirs in-process with the same oracle.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import Database from "better-sqlite3";
import { normalizePathKey } from "../../daemon/server/lib/comparable-path";
import { GIT_ARC_THREAD_REFS, LEGACY_GIT_ARC_AGENT_REFS, normalizeThreadId } from "../../shared/workbench/git/git-arc-storage";
import { REGISTRY_REF } from "../../daemon/server/lib/workbench/git/GitArcRegistry";
import GitArcStorageLayout from "../../daemon/server/lib/workbench/git/GitArcStorageLayout";
import WorkbenchGitRepository from "../../daemon/server/lib/workbench/git/WorkbenchGitRepository";
import { ensureMachineGitWorktree } from "../../daemon/server/lib/workbench/git/machine-git-worktrees";

export interface GitArcRehearsalRepository {
  source: string;
  copy: string;
  /** The checkout a linked worktree belongs to, for worktrees nested inside it. */
  parentCopy: string | null;
  refs: Array<{ ref: string; value: string }>;
  registry: string | null;
  /** Ref values naming objects the original no longer has; conversion leaves those refs where they are. */
  missing: ReadonlySet<string>;
}

type StorageRef = { ref: string; value: string };

/** Source repositories belong to the user; reads say so explicitly and nothing ever writes them. */
async function git(args: readonly string[], cwd: string, signal: AbortSignal, input?: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn("git", ["-c", "safe.directory=*", "-c", "core.longpaths=true", ...args], {
    cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], signal,
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  child.stdin.end(input ?? "");
  const [code] = await once(child, "exit", { signal });
  if (code !== 0) throw new Error(`git ${args.join(" ")} in ${cwd} failed (${code}): ${errors.trim()}`);
  return output;
}

async function exists(target: string) {
  try { await fs.stat(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readRefs(cwd: string, namespace: string, signal: AbortSignal, env?: NodeJS.ProcessEnv): Promise<StorageRef[]> {
  return (await git(["for-each-ref", "--format=%(refname) %(objectname)", namespace], cwd, signal, undefined, env))
    .split(/\r?\n/u).filter(Boolean).map(line => {
      const separator = line.lastIndexOf(" ");
      return { ref: line.slice(0, separator), value: line.slice(separator + 1) };
    }).sort((left, right) => left.ref.localeCompare(right.ref));
}

export async function readGitArcStorage(cwd: string, signal: AbortSignal, env?: NodeJS.ProcessEnv) {
  const refs = await readRefs(cwd, "refs/worktree/", signal, env);
  const registry = refs.find(({ ref }) => ref === REGISTRY_REF);
  return {
    refs,
    registry: registry ? await git(["cat-file", "blob", registry.value], cwd, signal, undefined, env) : null,
  };
}

async function missingObjects(cwd: string, values: readonly string[], signal: AbortSignal, env?: NodeJS.ProcessEnv) {
  if (!values.length) return new Set<string>();
  const output = await git(["cat-file", "--batch-check"], cwd, signal, `${[...new Set(values)].join("\n")}\n`, env);
  return new Set(output.split(/\r?\n/u).flatMap(line => line.endsWith(" missing") ? [line.slice(0, -" missing".length)] : []));
}

/** Catalogued Git checkouts the copied database knows that still hold provider-keyed arc refs on this machine. */
export async function planGitArcRehearsal(databasePath: string, signal: AbortSignal) {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  let roots: string[];
  try {
    roots = database.prepare(`
      SELECT DISTINCT root.root_path FROM workbench_project_roots root
      JOIN workbench_projects project ON project.id = root.project_id WHERE project.kind = 'git'
    `).pluck().all() as string[];
  } finally { database.close(); }
  const planned: Array<{ source: string; parentSource: string | null }> = [];
  for (const root of roots) {
    signal.throwIfAborted();
    if (!await exists(path.join(root, ".git"))) continue;
    // A `.git` Git cannot open holds nothing any daemon could read or convert.
    const legacy = await git(["for-each-ref", "--count=1", "--format=%(refname)", `${LEGACY_GIT_ARC_AGENT_REFS}/`], root, signal)
      .catch((error: unknown) => {
        if (error instanceof Error && /not a git repository/u.test(error.message)) return "";
        throw error;
      });
    if (!legacy.trim()) continue;
    const [gitDir = "", commonDir = ""] = (await git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], root, signal))
      .split(/\r?\n/u);
    const linked = normalizePathKey(path.resolve(gitDir)) !== normalizePathKey(path.resolve(commonDir));
    planned.push({ source: root, parentSource: linked ? path.dirname(path.resolve(commonDir)) : null });
  }
  return planned;
}

async function checkoutLike(source: string, copy: string, signal: AbortSignal) {
  const head = (await git(["rev-parse", "HEAD"], source, signal)).trim();
  const branch = (await git(["branch", "--show-current"], source, signal)).trim();
  await git(["checkout", "-q", ...(branch ? ["-B", branch] : ["--detach"]), head], copy, signal);
}

/**
 * Clones share the originals' objects through alternates and check out only tracked files; nested linked worktrees become
 * real worktrees of their parent's copy. Each copy then receives its original's per-worktree refs, registry included.
 */
export async function materializeGitArcRehearsal(
  planned: ReadonlyArray<{ source: string; parentSource: string | null }>,
  locate: (source: string) => string,
  signal: AbortSignal,
  progress: (label: string) => void = () => {},
) {
  const repositories: GitArcRehearsalRepository[] = [];
  const parents = new Set(planned.flatMap(({ parentSource }) => parentSource ? [parentSource] : []));
  const mains = [...new Map([...planned.filter(({ parentSource }) => !parentSource).map(({ source }) => source), ...parents]
    .map(source => [normalizePathKey(path.resolve(source)), source])).values()];
  for (const source of mains) {
    const copy = locate(source);
    progress(`copying ${source}`);
    await fs.mkdir(path.dirname(copy), { recursive: true });
    // The scenario root sits deep inside a checkout; copies need long paths where their originals did not.
    await git(["clone", "-q", "--shared", "--no-checkout", "--config", "core.longpaths=true", source, copy], path.dirname(copy), signal);
    await checkoutLike(source, copy, signal);
  }
  for (const { source, parentSource } of planned) {
    const copy = locate(source);
    const mainCopy = parentSource ? locate(parentSource) : null;
    if (mainCopy) {
      progress(`adding worktree ${source}`);
      const head = (await git(["rev-parse", "HEAD"], source, signal)).trim();
      await git(["worktree", "add", "-q", "--detach", copy, head], mainCopy, signal);
    }
    // Only a worktree inside its checkout borrows that checkout's owners; a sibling worktree is a project of its own.
    const parentCopy = mainCopy && normalizePathKey(copy).startsWith(`${normalizePathKey(mainCopy)}/`) ? mainCopy : null;
    const storage = await readGitArcStorage(source, signal);
    const missing = await missingObjects(source, storage.refs.map(({ value }) => value), signal);
    // Git refuses refs to absent objects, so those stay behind; conversion would have left them in place anyway.
    await git(["update-ref", "--stdin"], copy, signal, storage.refs.filter(({ value }) => !missing.has(value))
      .map(({ ref, value }) => `create ${ref} ${value}\n`).join(""));
    repositories.push({ source, copy, parentCopy, ...storage, missing });
  }
  return repositories;
}

/**
 * The owner a provider-keyed arc owner names at a checkout, read straight from the database: its own thread, an alias, or
 * the one thread a provider's native id names; it must be bound at the checkout, or at the checkout a nested worktree lives in.
 */
export function gitArcOwnerOracle(database: Database.Database) {
  const isThread = database.prepare("SELECT 1 FROM workbench_threads WHERE id = ?").pluck();
  const alias = database.prepare("SELECT thread_id FROM workbench_thread_legacy_aliases WHERE alias = ?").pluck();
  const natives = database.prepare(`
    SELECT DISTINCT thread_id FROM (
      SELECT thread_id, harness_id, native_thread_id FROM thread_turns
      UNION SELECT thread_id, harness_id, native_thread_id FROM workbench_pending_import_threads
    ) WHERE native_thread_id = @native AND (@harness IS NULL OR harness_id = @harness)
  `).pluck();
  const locations = database.prepare(`
    SELECT native_location FROM thread_turns WHERE thread_id = ?
    UNION SELECT native_location FROM workbench_pending_import_threads WHERE thread_id = ?
  `).pluck();
  const project = database.prepare("SELECT project_id FROM workbench_threads WHERE id = ?").pluck();
  const rootOwners = database.prepare("SELECT project_id, root_path FROM workbench_project_roots").all() as Array<{ project_id: string; root_path: string }>;
  const key = (value: string) => normalizePathKey(path.resolve(value));
  const ownerAt = (root: string) => rootOwners.find(row => key(row.root_path) === key(root))?.project_id ?? null;
  return (input: { harness: string | null; threadId: string; copy: string; parentCopy: string | null }) => {
    const canonical = isThread.get(input.threadId) ? input.threadId
      : alias.get(input.threadId) as string | undefined
        ?? (() => {
          const found = natives.all({ harness: input.harness, native: input.threadId }) as string[];
          return found.length === 1 ? found[0]! : null;
        })();
    if (!canonical) return null;
    const bound = new Set((locations.all(canonical, canonical) as string[]).map(key));
    if (bound.has(key(input.copy)) && project.get(canonical) === ownerAt(input.copy)) return canonical;
    return input.parentCopy && bound.has(key(input.parentCopy)) ? canonical : null;
  };
}

function legacyOwner(ref: string) {
  const segments = ref.slice(LEGACY_GIT_ARC_AGENT_REFS.length + 1).split("/");
  const kinds = new Set(["arc-outcomes", "arc-stash", "checkpoint-proposals", "checkpoints", "claim-loss", "edit-session", "process-documents"]);
  if (segments.length >= 2 && kinds.has(segments[1]!)) return { harness: null, threadId: segments[0]!, rest: segments.slice(1).join("/") };
  if (segments.length >= 3 && kinds.has(segments[2]!)) return { harness: segments[0]!, threadId: segments[1]!, rest: segments.slice(2).join("/") };
  return null;
}

/**
 * Every owned provider-keyed ref is at its owner's thread-keyed name with the same object, or stayed where it was because
 * another owned source holds that name with other contents, or is gone only because retention cleaned its owner. Refs no
 * thread owns are gone. Every owner's first registry row is its live entry; rows no thread owns are gone.
 */
export function verifyGitArcConversion(
  repository: GitArcRehearsalRepository,
  converted: { refs: StorageRef[]; registry: string | null },
  owner: ReturnType<typeof gitArcOwnerOracle>,
  cleaned: ReadonlySet<string>,
) {
  const after = new Map(converted.refs.map(({ ref, value }) => [ref, value]));
  let moved = 0;
  let kept = 0;
  let pruned = 0;
  for (const { ref, value } of repository.refs) {
    const legacy = ref.startsWith(`${LEGACY_GIT_ARC_AGENT_REFS}/`) ? legacyOwner(ref) : null;
    if (!legacy || repository.missing.has(value)) continue;
    const canonical = owner({ ...legacy, copy: repository.copy, parentCopy: repository.parentCopy });
    if (!canonical) {
      assert.equal(after.has(ref), false, `${repository.source}: unowned ${ref} must be deleted`);
      pruned += 1;
      continue;
    }
    const target = `${GIT_ARC_THREAD_REFS}/${normalizeThreadId(canonical)}/${legacy.rest}`;
    if (after.get(target) === undefined) {
      assert.ok(cleaned.has(canonical), `${repository.source}: ${ref} lost; expected ${target}`);
      continue;
    }
    if (after.has(ref)) {
      // Only a source shadowed by another holding the same thread-keyed name with other contents stays behind.
      assert.notEqual(after.get(target), value, `${repository.source}: ${ref} both moved and stayed`);
      kept += 1;
      continue;
    }
    if (after.get(target) === value) moved += 1;
  }
  if (repository.registry !== null) {
    const source = JSON.parse(repository.registry) as { entries?: Array<Record<string, unknown>> };
    assert.ok(converted.registry, `${repository.source}: the registry must survive conversion`);
    const registry = JSON.parse(converted.registry) as { entries: Array<Record<string, unknown>>; version: number };
    assert.equal(registry.version, 2, `${repository.source}: registry version`);
    const entries = new Map(registry.entries.map(entry => [entry.threadId as string, entry]));
    const owned = new Set<string>();
    for (const row of source.entries ?? []) {
      const canonical = owner({
        harness: typeof row.harness === "string" ? row.harness : null, threadId: row.threadId as string,
        copy: repository.copy, parentCopy: repository.parentCopy,
      });
      // Reads before conversion answered each owner with its first row; nothing read later duplicates or unowned rows.
      if (!canonical || owned.has(canonical)) continue;
      owned.add(canonical);
      const entry = entries.get(canonical);
      if (!entry && cleaned.has(canonical)) continue;
      const { harness: _harness, threadId: _threadId, ...expected } = row;
      assert.ok(entry, `${repository.source}: registry row of ${canonical} lost`);
      const { threadId: _entryThreadId, ...actual } = entry;
      assert.deepEqual(actual, expected, `${repository.source}: registry row of ${canonical} changed`);
    }
  }
  return { kept, moved, pruned };
}

/**
 * Machine Git dirs belong to drive roots the isolated daemon must never scan, so each converts in-process: a copy shares the
 * original's objects, receives its refs, and converts with owners the database admits as daemon-project threads.
 */
export async function rehearseMachineGitConversion(realMachineGit: string, privateRoot: string, databasePath: string, signal: AbortSignal) {
  let names: string[];
  try { names = (await fs.readdir(realMachineGit)).filter(name => name.endsWith(".git") && !name.startsWith(".")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const daemonThread = database.prepare(`
      SELECT 1 FROM workbench_threads thread JOIN workbench_projects project ON project.id = thread.project_id
      WHERE thread.id = ? AND project.kind = 'daemon'
    `).pluck();
    const natives = database.prepare(`
      SELECT DISTINCT thread_id FROM (
        SELECT thread_id, harness_id, native_thread_id FROM thread_turns
        UNION SELECT thread_id, harness_id, native_thread_id FROM workbench_pending_import_threads
      ) WHERE native_thread_id = @native AND (@harness IS NULL OR harness_id = @harness)
    `).pluck();
    const owner = (harness: string | null, threadId: string) => {
      const found = daemonThread.get(threadId) ? [threadId] : natives.all({ harness, native: threadId }) as string[];
      return found.length === 1 && daemonThread.get(found[0]) ? found[0]! : null;
    };
    const results = [];
    for (const name of names) {
      const source = path.join(realMachineGit, name);
      const sourceEnv = { ...process.env, GIT_DIR: source };
      const storage = await readGitArcStorage(path.dirname(source), signal, sourceEnv);
      const worktree = path.join(privateRoot, "machine-worktrees", name.replace(/\.git$/u, ""));
      await fs.mkdir(worktree, { recursive: true });
      const gitDir = await ensureMachineGitWorktree(worktree, path.join(privateRoot, "machine-git"));
      await fs.writeFile(path.join(gitDir, "objects", "info", "alternates"), `${path.join(source, "objects").replace(/\\/gu, "/")}\n`);
      const copyEnv = { ...process.env, GIT_DIR: gitDir };
      const missing = await missingObjects(path.dirname(source), storage.refs.map(({ value }) => value), signal, sourceEnv);
      await git(["update-ref", "--stdin"], worktree, signal, storage.refs.filter(({ value }) => !missing.has(value))
        .map(({ ref, value }) => `create ${ref} ${value}\n`).join(""), copyEnv);
      const repository = await WorkbenchGitRepository.open(worktree);
      const result = await GitArcStorageLayout.convert(repository, async input => owner(input.harness, input.threadId));
      const converted = await readGitArcStorage(worktree, signal, copyEnv);
      const rehearsal = { source, copy: worktree, parentCopy: null, ...storage, missing };
      const checked = verifyGitArcConversion(rehearsal, converted, input => owner(input.harness, input.threadId), new Set());
      assert.equal((await GitArcStorageLayout.convert(repository, async input => owner(input.harness, input.threadId))).converted, false,
        `${source}: conversion must not repeat`);
      results.push({ source, result, ...checked });
    }
    return results;
  } finally { database.close(); }
}
