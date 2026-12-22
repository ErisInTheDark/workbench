/*
 * Exports:
 * - GitIdentityActor/GitDefaultIdentity: Git's resolved author and committer, and whether their dates came from env.
 * - default gitDefaultIdentity: Git's default identity for a repository, cached per process until a config file or env
 *   value it could come from changes, and shared with repositories whose config files hold the same bytes.
 * - gitConfigValues: the repository's effective config from the same cached lookup, or null when it cannot be cached.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { gitProcesses } from "./GitProcessHost";
import gitRepositoryFacts from "./git-repository-facts";

export interface GitIdentityActor { date: string; email: string; name: string }
export interface GitDefaultIdentity {
  author: GitIdentityActor;
  authorDateFromEnvironment: boolean;
  committer: GitIdentityActor;
  committerDateFromEnvironment: boolean;
}

const IDENT_LINE = /^(.*) <(.*)> (\d+ [+-]\d{4})$/u;
/** Env Git reads identity, config locations or config itself from. */
const IDENTITY_ENV = /^(?:GIT_|EMAIL$|HOME$|XDG_CONFIG_HOME$|USERPROFILE$|HOMEDRIVE$|HOMEPATH$)/u;
/** A file stamped this close to a lookup's start may have changed during it, given clock and stamping jitter. */
const RACY_MTIME_MS = 100;

interface CachedIdentity {
  config: ReadonlyMap<string, string> | null;
  identity: GitDefaultIdentity | null;
  /** Env part of the key; lookups only lend to the same env. */
  environment: string;
  /**
   * Repository config files and their bytes, when nothing else the lookup read depends on where the repository is, so
   * another repository whose config files hold the same bytes gets the same answer.
   */
  portable: { files: readonly string[]; text: string } | null;
  stamp: string;
  watched: readonly string[];
}
const cache = new Map<string, CachedIdentity>();

function parseIdent(value: string | undefined): GitIdentityActor | null {
  const match = value ? IDENT_LINE.exec(value) : null;
  return match ? { name: match[1]!, email: match[2]!, date: match[3]! } : null;
}

function isMissing(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"));
}

/** Git exits nonzero when it cannot determine an identity; commit-tree then reports that failure itself. */
async function runOrNull(root: string, args: string[], env: NodeJS.ProcessEnv) {
  try {
    return await gitProcesses.runText({ args, cwd: root, env });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "number") return null;
    throw error;
  }
}

function parseIdentity(variables: string, env: NodeJS.ProcessEnv): GitDefaultIdentity | null {
  const values = new Map<string, string>();
  for (const line of variables.split(/\r?\n/u)) {
    const separator = line.indexOf("=");
    if (separator > 0) values.set(line.slice(0, separator).toLowerCase(), line.slice(separator + 1));
  }
  const encoding = values.get("i18n.commitencoding");
  if (encoding && !/^utf-?8$/iu.test(encoding)) return null;
  const author = parseIdent(values.get("git_author_ident"));
  const committer = parseIdent(values.get("git_committer_ident"));
  if (!author || !committer) return null;
  return {
    author,
    authorDateFromEnvironment: Boolean(env.GIT_AUTHOR_DATE),
    committer,
    committerDateFromEnvironment: Boolean(env.GIT_COMMITTER_DATE),
  };
}

/**
 * Every file the identity could come from: those that supplied config (includes too), plus where system, global and
 * repository config would live, so creating one is noticed. Null when config also comes from something no file stamp
 * covers, or follows the branch.
 */
async function watchedConfig(root: string, variables: string, config: string) {
  const candidates = variables.split(/\r?\n/u).flatMap(line => (
    /^GIT_CONFIG_(?:SYSTEM|GLOBAL)=(.+)$/u.exec(line)?.[1] ?? []
  )).map(candidate => path.resolve(candidate));
  // Gits that do not name their config locations cannot have a new one noticed.
  if (!candidates.length) return null;
  const repository = await repositoryConfigFiles(root);
  const fields = config.split("\0");
  const origins: string[] = [];
  let includes = false;
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [origin, entry] = [fields[index]!, fields[index + 1]!.toLowerCase()];
    if (entry.startsWith("includeif.onbranch:")) return null;
    if (entry.startsWith("include.") || entry.startsWith("includeif.")) includes = true;
    // Command-line config arrives through `GIT_CONFIG_*` env, which the stamp already covers.
    if (origin === "command line:") continue;
    if (!origin.startsWith("file:")) return null;
    origins.push(path.resolve(root, origin.slice("file:".length)));
  }
  const fixed = new Set([...candidates, ...repository]);
  return {
    // Includes may resolve against the repository's location, and other files only an include names.
    portable: !includes && origins.every(origin => fixed.has(origin)) ? repository : null,
    watched: [...new Set([...fixed, ...origins])].sort(),
  };
}

async function repositoryConfigFiles(root: string) {
  const { commonDirectory, gitDirectory } = await gitRepositoryFacts(root);
  return [path.join(commonDirectory, "config"), path.join(gitDirectory, "config.worktree")];
}

async function readTexts(files: readonly string[]) {
  return JSON.stringify(await Promise.all(files.map(async file => await fs.readFile(file, "utf8").catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  }))));
}

function environmentKey(env: NodeJS.ProcessEnv) {
  return JSON.stringify(Object.entries(env).filter(([key, value]) => value !== undefined && IDENTITY_ENV.test(key)).sort(([left], [right]) => (
    left < right ? -1 : left > right ? 1 : 0
  )));
}

async function stampOf(watched: readonly string[]) {
  const files = await Promise.all(watched.map(async file => {
    try {
      const { ino, mtimeMs, size } = await fs.stat(file);
      return { ino, mtimeMs, size };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }));
  return { files, stamp: JSON.stringify(files) };
}

/** Last value per key of `config --list -z`; a key listed without a value is Git's implicit true. */
function parseConfigValues(config: string) {
  const values = new Map<string, string>();
  const fields = config.split("\0");
  for (let index = 1; index < fields.length; index += 2) {
    const entry = fields[index]!;
    const separator = entry.indexOf("\n");
    if (separator < 0) values.set(entry, "true");
    else values.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  return values;
}

/**
 * `git var -l`'s identity and the effective config, resolved once and reused while every config file and env value they
 * could come from stays as it was, so operations spawn no Git process for them. Config is null, and nothing is cached,
 * when a config source has no file to stamp.
 */
async function lookup(root: string, env: NodeJS.ProcessEnv): Promise<Pick<CachedIdentity, "config" | "identity">> {
  const environment = environmentKey(env);
  // Lookups are kept per repository and env, so callers passing different Git env never evict each other.
  const key = JSON.stringify([root, environment]);
  const known = cache.get(key);
  if (known && known.stamp === (await stampOf(known.watched)).stamp) return known;
  cache.delete(key);
  const lookedUpAt = Date.now();
  const borrowed = await borrow(root, environment, lookedUpAt);
  if (borrowed) {
    cache.set(key, borrowed);
    return borrowed;
  }
  const [variables, config] = await Promise.all([
    runOrNull(root, ["var", "-l"], env),
    runOrNull(root, ["config", "--list", "--show-origin", "-z"], env),
  ]);
  if (variables === null) return { config: null, identity: null };
  const identity = parseIdentity(variables, env);
  const sources = config === null ? null : await watchedConfig(root, variables, config);
  if (!sources || config === null) return { config: null, identity };
  const values = parseConfigValues(config);
  const { files, stamp } = await stampOf(sources.watched);
  // A config file written during the lookup may or may not be reflected, so only a settled lookup is reused.
  if (files.every(file => !file || file.mtimeMs < lookedUpAt - RACY_MTIME_MS)) {
    const portable = sources.portable ? { files: sources.portable, text: await readTexts(sources.portable) } : null;
    cache.set(key, { config: values, environment, identity, portable, stamp, watched: sources.watched });
  }
  return { config: values, identity };
}

/**
 * Another repository's still-current lookup, when this one's config files hold the same bytes and that lookup read
 * nothing else that depends on where a repository is; a new repository then spawns no Git for its identity or config.
 */
async function borrow(root: string, environment: string, lookedUpAt: number): Promise<CachedIdentity | null> {
  const lenders = [...cache.values()].filter(entry => entry.environment === environment && entry.portable);
  if (!lenders.length) return null;
  const files = await repositoryConfigFiles(root);
  const text = await readTexts(files);
  for (const lender of lenders) {
    if (lender.portable!.text !== text || lender.stamp !== (await stampOf(lender.watched)).stamp) continue;
    const lent = new Set(lender.portable!.files);
    const watched = [...new Set([...lender.watched.filter(file => !lent.has(file)), ...files])].sort();
    const stamp = await stampOf(watched);
    if (stamp.files.some(file => file && file.mtimeMs >= lookedUpAt - RACY_MTIME_MS)) return null;
    return { config: lender.config, environment, identity: lender.identity, portable: { files, text }, stamp: stamp.stamp, watched };
  }
  return null;
}

export default async function gitDefaultIdentity(root: string, env: NodeJS.ProcessEnv): Promise<GitDefaultIdentity | null> {
  return (await lookup(root, env)).identity;
}

/** The repository's effective config by key (last value wins), or null when only asking Git can tell. */
export async function gitConfigValues(root: string, env: NodeJS.ProcessEnv): Promise<ReadonlyMap<string, string> | null> {
  return (await lookup(root, env)).config;
}
