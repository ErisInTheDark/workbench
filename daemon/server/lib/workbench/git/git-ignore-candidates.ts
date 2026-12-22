/*
 * Exports:
 * - GitIgnoreCandidateOptions: whether paths are judged with the index, as `check-ignore` without `--no-index` does.
 * - default gitIgnoreCandidates: the paths Git's ignore rules could exclude, or whose check Git would reject; every other
 *   path is provably not ignored, so only these need `git check-ignore`.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { gitConfigValues } from "./git-default-identity";
import type { GitRepositoryFacts } from "./git-repository-facts";

export interface GitIgnoreCandidateOptions {
  /** Judge as `check-ignore` without `--no-index`: sparse indexes supply rule files and submodule paths are refused. */
  index: boolean;
}

/** A rule file's rules, widened: anchored ones test the path and each ancestor folder, the rest each path component. */
interface WideRules { anchored: RegExp | null; component: RegExp | null }

const UTF8_BOM = "﻿";
const NO_RULES: WideRules = { anchored: null, component: null };

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? String(error.code) : "";
}

function isMissing(error: unknown) {
  return errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";
}

function escapeRegExp(value: string) {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

/**
 * A pattern body as a regex matching at least what Git's would: wildcards cross folders, `**\/` may match nothing, an
 * escaped or `?` character is any character, and a bracket expression swallows everything up to the body's last `]`.
 */
function wideSource(body: string) {
  let source = "";
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;
    if (character === "*") {
      let end = index;
      while (body[end + 1] === "*") end += 1;
      if (end > index && body[end + 1] === "/") {
        source += "(?:.*/)?";
        index = end + 1;
      } else {
        source += ".*";
        index = end;
      }
    } else if (character === "?") {
      source += ".";
    } else if (character === "\\") {
      source += ".";
      index += 1;
    } else if (character === "[") {
      source += ".*";
      const close = body.lastIndexOf("]");
      if (close <= index) return source;
      index = close;
    } else {
      source += escapeRegExp(character);
    }
  }
  return source;
}

/**
 * One line's rule, or null for lines that can never ignore anything. Negations only re-include, so they are dropped;
 * folder-only rules match files too; trailing whitespace, however Git would trim or keep it, may be followed by anything.
 */
function compileRule(rawLine: string): { anchored: boolean; source: string } | null {
  let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (!line || line.startsWith("#") || line.startsWith("!")) return null;
  const open = /\s$/u.test(line);
  if (open) line = line.replace(/[\s\\]+$/u, "");
  line = line.replace(/\/+$/u, "");
  const anchored = line.includes("/");
  const source = `${wideSource(line.replace(/^\/+/u, ""))}${open ? ".*" : ""}`;
  return { anchored, source: source || ".*" };
}

function compileRules(contents: string): WideRules {
  const anchored: string[] = [];
  const component: string[] = [];
  for (const line of (contents.startsWith(UTF8_BOM) ? contents.slice(1) : contents).split("\n")) {
    const rule = compileRule(line);
    if (rule) (rule.anchored ? anchored : component).push(rule.source);
  }
  // Case-insensitive covers `core.ignoreCase` either way; dotAll lets wildcards cross any character Git's would.
  const compile = (sources: string[]) => sources.length ? new RegExp(`^(?:${sources.join("|")})$`, "is") : null;
  return { anchored: compile(anchored), component: compile(component) };
}

function matches(rules: WideRules, relative: string) {
  const components = relative.split("/");
  return components.some((component, index) => (
    rules.component?.test(component) || rules.anchored?.test(components.slice(0, index + 1).join("/"))
  ));
}

/** Every location Git could take a home folder from, since Git for Windows derives HOME when it is unset. */
function homes(env: NodeJS.ProcessEnv) {
  const derived = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : undefined;
  return [...new Set([env.HOME, env.USERPROFILE, derived].filter((home): home is string => Boolean(home)))];
}

/** Files `core.excludesFile` could name, or null when its value needs Git's own path expansion. */
function excludesFiles(root: string, env: NodeJS.ProcessEnv, config: ReadonlyMap<string, string>) {
  const configured = config.get("core.excludesfile");
  if (configured === undefined) {
    return [
      ...env.XDG_CONFIG_HOME ? [path.join(env.XDG_CONFIG_HOME, "git", "ignore")] : [],
      ...homes(env).map(home => path.join(home, ".config", "git", "ignore")),
    ];
  }
  if (/^~[/\\]/u.test(configured)) return homes(env).map(home => path.join(home, configured.slice(2)));
  if (!configured || configured.startsWith("~") || configured.startsWith("%(")) return null;
  return [path.resolve(root, configured)];
}

/** Skip-worktree entries, which make Git read missing rule files from the index, need index version 3+; a split index keeps entries elsewhere. */
async function indexMayHoldRuleFiles(facts: GitRepositoryFacts, env: NodeJS.ProcessEnv) {
  if (env.GIT_INDEX_FILE) return true;
  for (const directory of new Set([facts.gitDirectory, facts.commonDirectory])) {
    if ((await fs.readdir(directory)).some(name => name.startsWith("sharedindex."))) return true;
  }
  let handle;
  try {
    handle = await fs.open(path.join(facts.gitDirectory, "index"), "r");
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, 8, 0);
    return bytesRead < 8 || header.toString("latin1", 0, 4) !== "DIRC" || header.readUInt32BE(4) >= 3;
  } finally {
    await handle.close();
  }
}

/** File contents, or null when absent; any other failure leaves the batch to Git. */
async function readOptional(file: string) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Submodule paths `.gitmodules` registers, lowercased; null when a quoted or escaped value needs Git's config parser. */
async function submodulePaths(root: string) {
  const text = await readOptional(path.join(root, ".gitmodules"));
  if (text === null) return new Set<string>();
  const paths = new Set<string>();
  for (const [, value] of text.matchAll(/^\s*path\s*=(.*)$/gimu)) {
    const trimmed = value!.trim();
    if (/["\\;#]/u.test(trimmed)) return null;
    paths.add(trimmed.toLowerCase());
  }
  return paths;
}

/** Per batch: rule files and folder facts are read once however many paths share them. */
class IgnoreBatch {
  private readonly rules = new Map<string, Promise<WideRules>>();
  private readonly folders = new Map<string, Promise<"folder" | "missing" | "refused">>();

  /** `submodules` is set only when judging with the index, where Git refuses paths inside one. */
  constructor(private readonly root: string, private readonly submodules: ReadonlySet<string> | null) {}

  read(file: string) {
    let known = this.rules.get(file);
    if (!known) {
      known = readOptional(file).then(contents => contents === null ? NO_RULES : compileRules(contents));
      this.rules.set(file, known);
    }
    return known;
  }

  /** Git refuses paths beyond a symlink or non-folder, and with the index, paths inside a submodule, populated or not. */
  private folder(relative: string) {
    let known = this.folders.get(relative);
    if (!known) {
      known = (async () => {
        if (this.submodules?.has(relative.toLowerCase())) return "refused";
        const absolute = path.join(this.root, relative);
        const stats = await fs.lstat(absolute).catch((error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        });
        if (!stats) return "missing";
        if (!stats.isDirectory()) return "refused";
        if (!this.submodules) return "folder";
        return await fs.lstat(path.join(absolute, ".git")).then(() => "refused" as const, (error: unknown) => {
          if (isMissing(error)) return "folder" as const;
          throw error;
        });
      })();
      this.folders.set(relative, known);
    }
    return known;
  }

  async candidate(filePath: string, shared: readonly WideRules[]) {
    const relative = filePath.replace(/\/+$/u, "");
    const components = relative.split("/");
    if (shared.some(rules => matches(rules, relative))) return true;
    for (let depth = 0; depth < components.length; depth += 1) {
      const base = components.slice(0, depth).join("/");
      if (depth > 0) {
        const folder = await this.folder(base);
        if (folder === "refused") return true;
        // Nothing below a missing folder exists to supply rules, though a registered submodule there is still refused.
        if (folder === "missing") {
          return components.slice(depth, -1).some((_, offset) => (
            this.submodules?.has(components.slice(0, depth + offset + 1).join("/").toLowerCase())
          ));
        }
      }
      const rules = await this.read(path.join(this.root, base, ".gitignore"));
      if (matches(rules, components.slice(depth).join("/"))) return true;
    }
    return false;
  }
}

/**
 * Paths whose answer only Git can give, in input order: any rule that could match them or a folder above them, rules
 * read from anywhere that could supply them, or a check Git would refuse. Superset by construction, so a path left out
 * is never ignored; when a rule source cannot be pinned down, every path is returned.
 */
export default async function gitIgnoreCandidates(
  root: string,
  env: NodeJS.ProcessEnv,
  facts: GitRepositoryFacts,
  paths: readonly string[],
  { index }: GitIgnoreCandidateOptions,
): Promise<readonly string[]> {
  if (!paths.length) return paths;
  try {
    const config = await gitConfigValues(root, env);
    const excludes = config && excludesFiles(root, env, config);
    if (!excludes || (index && await indexMayHoldRuleFiles(facts, env))) return paths;
    const submodules = index ? await submodulePaths(root) : null;
    if (index && !submodules) return paths;
    const batch = new IgnoreBatch(root, submodules);
    const shared = await Promise.all([
      ...new Set([path.join(facts.gitDirectory, "info", "exclude"), path.join(facts.commonDirectory, "info", "exclude"), ...excludes]),
    ].map(file => batch.read(file)));
    const verdicts = await Promise.all(paths.map(filePath => batch.candidate(filePath, shared)));
    return paths.filter((_, position) => verdicts[position]);
  } catch {
    // Any rule source or folder this cannot read is Git's to judge, with Git's own errors.
    return paths;
  }
}
