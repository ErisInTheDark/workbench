/*
 * Exports:
 * - default GitForeignCheckout: reads another checkout (clone or linked worktree) without trusting it. Its refs and objects
 *   are read in-process as data; Git runs against a Workbench-owned Git dir that borrows the checkout's objects and files,
 *   so the checkout's config (filters, fsmonitor, includes) never loads and Git's ownership check never applies.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { listWorktreeContentChanges } from "workbench-shared/workbench/git/worktree-content-changes";
import { resolveGitDirectory } from "../../git";
import { readGitConfigValue } from "../../git-config-text";
import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import GitObjectStore, { GitUnsupportedExpressionError } from "./GitObjectStore";
import { gitProcesses } from "./GitProcessHost";
import type { GitRepositoryFacts } from "./git-repository-facts";
import type { GitTreeFile } from "./WorkbenchGitRepository";

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const PATHSPEC_ARGUMENT_BUDGET = 16_000;
/** Line ending settings copied from the checkout when plain, so files it converts are not all read as changed. */
const LINE_ENDING_VALUES: Readonly<Record<string, readonly string[]>> = {
  autocrlf: ["true", "false", "input"],
  eol: ["lf", "crlf", "native"],
};
/** Inherited env that would point Git back at some other repository's layout. */
const LAYOUT_ENV = new Set(["GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"]);

function isMissing(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function readOptional(file: string) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readFacts(root: string): Promise<{ config: string; facts: GitRepositoryFacts } | null> {
  const gitDirectory = await resolveGitDirectory(root);
  if (!gitDirectory) return null;
  const common = (await readOptional(path.join(gitDirectory, "commondir")))?.trim();
  const commonDirectory = common ? path.resolve(gitDirectory, common) : gitDirectory;
  const config = await readOptional(path.join(commonDirectory, "config")) ?? "";
  const format = (readGitConfigValue(config, "extensions", null, "objectformat") ?? "sha1").toLowerCase();
  const refFormat = (readGitConfigValue(config, "extensions", null, "refstorage") ?? "files").toLowerCase();
  if (format !== "sha1" && format !== "sha256") throw new Error(`${root} uses an unsupported Git object format (${format}).`);
  // Reftable refs are read by spawning Git in the checkout, which would load its config.
  if (refFormat !== "files") throw new Error(`${root} keeps its refs in ${refFormat}; only files-backend checkouts can be read.`);
  return {
    config,
    facts: {
      commonDirectory, format, gitDirectory, idLength: format === "sha1" ? 40 : 64,
      objectsDirectory: path.join(commonDirectory, "objects"), refFormat: "files",
    },
  };
}

function lineEndingArgs(config: string) {
  return Object.entries(LINE_ENDING_VALUES).flatMap(([key, allowed]) => {
    const value = readGitConfigValue(config, "core", null, key)?.toLowerCase();
    return value && allowed.includes(value) ? ["-c", `core.${key}=${value}`] : [];
  });
}

function literalPathspecs(roots: readonly string[]) {
  if (!roots.length || roots.includes(".")) return [];
  const pathspecs = roots.map(root => `:(literal)${root}`);
  return pathspecs.reduce((total, pathspec) => total + pathspec.length + 1, 0) > PATHSPEC_ARGUMENT_BUDGET ? [] : ["--", ...pathspecs];
}

export default class GitForeignCheckout {
  /** Null when `root` holds no checkout of its own; callers `dispose` what they open. */
  static async open(root: string) {
    const resolved = path.resolve(root);
    const read = await readFacts(resolved);
    if (!read) return null;
    const temporary = await WorkbenchTemporaryDirectory.create("workbench-foreign-checkout-");
    try {
      const gitDirectory = path.join(temporary.path, "git");
      await gitProcesses.runText({
        args: ["init", "--bare", "--quiet", `--object-format=${read.facts.format}`, gitDirectory], cwd: temporary.path, env: process.env,
      });
      const exclude = await readOptional(path.join(read.facts.commonDirectory, "info", "exclude"));
      if (exclude !== null) {
        await fs.mkdir(path.join(gitDirectory, "info"), { recursive: true });
        await fs.writeFile(path.join(gitDirectory, "info", "exclude"), exclude);
      }
      return new GitForeignCheckout(resolved, read.facts, temporary, gitDirectory, lineEndingArgs(read.config));
    } catch (error) {
      await temporary.dispose();
      throw error;
    }
  }

  readonly #env: NodeJS.ProcessEnv;

  private constructor(
    readonly root: string,
    private readonly facts: GitRepositoryFacts,
    private readonly temporary: WorkbenchTemporaryDirectory,
    gitDirectory: string,
    private readonly configArgs: readonly string[],
  ) {
    this.#env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !LAYOUT_ENV.has(name))),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: facts.objectsDirectory,
      GIT_DIR: gitDirectory,
      GIT_INDEX_FILE: path.join(temporary.path, "index"),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_WORK_TREE: root,
    };
  }

  async dispose() {
    await this.temporary.dispose();
  }

  async #git(args: readonly string[], signal?: AbortSignal) {
    return await gitProcesses.runText({
      args: ["-c", "core.fsmonitor=false", ...this.configArgs, ...args], cwd: this.root, env: this.#env,
      maxBuffer: GIT_MAX_BUFFER, ...(signal ? { signal } : {}),
    });
  }

  async #withObjects<T>(work: (store: GitObjectStore) => Promise<T>) {
    const store = new GitObjectStore(this.facts);
    try {
      return await work(store);
    } finally {
      await store.close();
    }
  }

  /** A commit id for `revision` as Git would read it in the checkout (`HEAD`, `main~1`, tags, remotes, ids); null when none. */
  async resolveCommit(revision: string) {
    const [, name = "", navigation = ""] = /^([^~^:]*)([\s\S]*)$/u.exec(revision) ?? [];
    const candidates = name ? [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`] : [];
    return await this.#withObjects(async (store) => {
      for (const candidate of candidates) {
        try {
          const [object] = await store.read([`${candidate}${navigation}^{commit}`], "info");
          if (object?.type === "commit") return object.objectId;
        } catch (error) {
          if (!(error instanceof GitUnsupportedExpressionError)) throw error;
        }
      }
      return null;
    });
  }

  /** Worktree paths under `roots` whose content differs from `commit`, untracked ones the checkout does not ignore included. */
  async changedPaths(commit: string, roots: readonly string[], signal?: AbortSignal) {
    await this.#git(["read-tree", commit], signal);
    return await listWorktreeContentChanges(async args => await this.#git(args, signal), literalPathspecs(roots), { untracked: true });
  }

  /** `commit`'s blob bytes and modes at `paths`; null where it holds no file. */
  async readCommitFiles(commit: string, paths: readonly string[], signal?: AbortSignal) {
    const wanted = new Set(paths);
    const entries = new Map<string, { id: string; mode: string }>();
    for (const record of (await this.#git(["ls-tree", "-r", "-z", "--full-tree", commit], signal)).split("\0")) {
      const [, mode, id, filePath] = /^(\d{6}) blob ([0-9a-f]+)\t([\s\S]+)$/u.exec(record) ?? [];
      if (mode && id && filePath && wanted.has(filePath)) entries.set(filePath, { id, mode });
    }
    const ids = [...new Set([...entries.values()].map(entry => entry.id))];
    const objects = ids.length ? await this.#withObjects(async store => await store.read(ids)) : [];
    const bytesById = new Map(ids.map((id, index) => [id, objects[index]?.contents ?? null]));
    return new Map(paths.map((filePath): [string, GitTreeFile | null] => {
      const entry = entries.get(filePath);
      const bytes = entry ? bytesById.get(entry.id) : null;
      return [filePath, entry && bytes ? { bytes, mode: entry.mode } : null];
    }));
  }
}
