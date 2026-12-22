/*
 * Exports:
 * - GitRepositoryFacts: where a repository's own Git dir, common dir and object store live, and its hash and ref formats.
 * - default gitRepositoryFacts: one lookup per repository root per process, shared by every in-process Git reader and
 *   writer; plain roots are read from Git's own files, the rest ask `rev-parse`.
 * - resolveGitRepositoryRoot: a directory's worktree root, learning that root's facts in the same lookup.
 */
import fs from "node:fs/promises";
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

/** Env that moves where Git looks for, or finds, a repository; any of it leaves discovery to Git. */
const DISCOVERY_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
] as const;
/** Config that, from anywhere, changes a repository's root or layout. */
const LAYOUT_KEYS = /\b(?:core\.(?:worktree|bare)|extensions\.|include(?:if)?\.)/iu;

async function exists(file: string, kind: "file" | "directory") {
  try {
    const stats = await fs.lstat(file);
    return kind === "file" ? stats.isFile() : stats.isDirectory();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

/**
 * The few repository config values that decide layout, read line by line; null for anything this reader cannot be sure
 * it reads as Git would (includes, quoting, continuations, unknown sections' syntax), so Git is asked instead.
 */
function readLayoutConfig(text: string) {
  const values = new Map<string, string>();
  let section = "";
  for (const raw of text.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[([A-Za-z0-9.-]+)(?:\s+"[^"\\]*")?\]$/u.exec(line);
    if (header) {
      section = header[1]!.toLowerCase();
      continue;
    }
    if (line.startsWith("[") || line.endsWith("\\")) return null;
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/u.exec(line);
    if (!entry) return null;
    const key = `${section}.${entry[1]!.toLowerCase()}`;
    if (section === "include" || section === "includeif") return null;
    if (section !== "core" && section !== "extensions") continue;
    const value = (entry[2] ?? "true").replace(/\s[#;].*$/u, "").trim();
    if (/["\\]/u.test(value)) return null;
    values.set(key, value.toLowerCase());
  }
  return values;
}

/**
 * A repository root's facts read from Git's own files, when `dir` is one Git would answer for itself: a real `.git`
 * directory at exactly this spelling, no env or config moving the root or layout, and formats this reader knows.
 * Null whenever any of that is unsure; the caller then asks `rev-parse`.
 */
async function readPlainRepositoryFacts(dir: string, env: NodeJS.ProcessEnv): Promise<GitRepositoryFacts | null> {
  if (DISCOVERY_ENV.some(name => env[name] !== undefined)) return null;
  const commandLine = Object.entries(env).filter(([name]) => name === "GIT_CONFIG_PARAMETERS" || /^GIT_CONFIG_KEY_\d+$/u.test(name));
  if (commandLine.some(([, value]) => value && LAYOUT_KEYS.test(value))) return null;
  const root = path.resolve(dir);
  // Git answers with the resolved path; a junction, link or other casing would make the two roots differ.
  if (await fs.realpath(root).catch(() => null) !== root) return null;
  const gitDirectory = path.join(root, ".git");
  if (!await exists(gitDirectory, "directory") || await exists(path.join(gitDirectory, "commondir"), "file")) return null;
  const [head, objects, text] = await Promise.all([
    exists(path.join(gitDirectory, "HEAD"), "file"),
    exists(path.join(gitDirectory, "objects"), "directory"),
    fs.readFile(path.join(gitDirectory, "config"), "utf8").catch(() => null),
  ]);
  if (!head || !objects || text === null) return null;
  const config = readLayoutConfig(text);
  if (!config) return null;
  const version = config.get("core.repositoryformatversion") ?? "0";
  if (version !== "0" && version !== "1") return null;
  if (config.has("core.worktree") || (config.get("core.bare") ?? "false") !== "false") return null;
  const format = config.get("extensions.objectformat") ?? "sha1";
  const refFormat = config.get("extensions.refstorage") ?? "files";
  const understood = new Set(["extensions.objectformat", "extensions.refstorage"]);
  if ([...config.keys()].some(key => key.startsWith("extensions.") && !understood.has(key))) return null;
  if ((format !== "sha1" && format !== "sha256") || (refFormat !== "files" && refFormat !== "reftable")) return null;
  return {
    gitDirectory, commonDirectory: gitDirectory, objectsDirectory: path.join(gitDirectory, "objects"),
    format, idLength: format === "sha1" ? 40 : 64, refFormat,
  };
}

export default function gitRepositoryFacts(root: string): Promise<GitRepositoryFacts> {
  return known.get(root) ?? remember(root, (async () => {
    const env = { ...process.env, ...machineGitEnvironment(root) };
    return await readPlainRepositoryFacts(root, env) ?? parseFacts(root, await revParse(root, FACT_ARGS, env));
  })());
}

/**
 * `cwd`'s worktree root. When `isRoot` accepts it (`cwd` is the root itself, so both lookups see one environment), the
 * same lookup records its facts: opening a repository and reading it in-process costs at most one Git process, and none
 * when `cwd` is a plain repository root Git's own files describe.
 */
export async function resolveGitRepositoryRoot(cwd: string, env: NodeJS.ProcessEnv, isRoot: (root: string) => boolean) {
  const plain = await readPlainRepositoryFacts(cwd, env);
  if (plain) {
    const root = path.resolve(cwd);
    if (isRoot(root) && !known.has(root)) void remember(root, Promise.resolve(plain));
    return root;
  }
  const [top = "", ...facts] = await revParse(cwd, ["--show-toplevel", ...FACT_ARGS], env);
  if (!top) throw new Error("Unable to find Git repository root.");
  const root = path.resolve(top);
  if (isRoot(root) && !known.has(root)) void remember(root, (async () => parseFacts(root, facts))());
  return root;
}
