/*
 * Exports:
 * - readGitConfigValue: read one value from Git config text the way `git config --no-includes --get` does.
 * - readGitSubmodules/GitSubmodule/GitSubmoduleIgnore: the submodules a checkout's `.gitmodules` registers, with Workbench's
 *   `workbench-patch` key; `GitSubmodule.recordsPins` says whether their HEAD moves get recorded as gitlinks.
 * Pure file reads and parsing, with no Git process host, so workers such as wb rg's can load it.
 */
import fs from "node:fs/promises";
import path from "node:path";

interface GitConfigEntry {
  /** Lowercased, as Git compares section names. */
  section: string;
  /** Quoted subsections keep their case; dotted ones are lowercased. */
  subsection: string | null;
  /** Lowercased, as Git compares variable names. */
  key: string;
  value: string;
}

/** Every assignment in Git config text, in file order, with `--no-includes` semantics. */
function* gitConfigEntries(text: string): Generator<GitConfigEntry> {
  let current: Pick<GitConfigEntry, "section" | "subsection"> | null = null;
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!.trimStart();
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/u.exec(line);
    if (header) {
      const [name, dotted] = header[1]!.split(/\.(.*)/u);
      const subsection = header[2] !== undefined ? header[2].replace(/\\(.)/gu, "$1") : dotted?.toLowerCase() ?? null;
      current = { section: name!.toLowerCase(), subsection };
      line = line.slice(header[0].length).trimStart();
    }
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const assignment = /^([A-Za-z][A-Za-z0-9-]*)\s*(=\s*(.*))?$/u.exec(line);
    // Git itself refuses malformed files rather than guessing; identity derived from one must fail too.
    if (!assignment || !current) throw new Error(`Git config is malformed at line ${index + 1}.`);
    let raw = assignment[3] ?? null;
    while (raw !== null && /(^|[^\\])(\\\\)*\\$/u.test(raw) && index + 1 < lines.length) raw = raw.slice(0, -1) + lines[++index];
    yield { ...current, key: assignment[1]!.toLowerCase(), value: raw === null ? "true" : parseGitConfigText(raw) };
  }
}

function parseGitConfigText(raw: string) {
  let value = "";
  let quoted = false;
  let pendingSpace = "";
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]!;
    if (character === "\\") {
      const next = raw[++index];
      const escaped = next === "n" ? "\n" : next === "t" ? "\t" : next === "b" ? "\b" : next ?? "";
      value += pendingSpace + escaped;
      pendingSpace = "";
    } else if (character === "\"") {
      value += pendingSpace;
      pendingSpace = "";
      quoted = !quoted;
    } else if (!quoted && (character === "#" || character === ";")) {
      break;
    } else if (!quoted && /\s/u.test(character)) {
      if (value) pendingSpace += character;
    } else {
      value += pendingSpace + character;
      pendingSpace = "";
    }
  }
  return value;
}

/** One value from Git config text with `--no-includes` semantics; the last assignment wins, like `git config --get`. */
export function readGitConfigValue(text: string, section: string, subsection: string | null, key: string) {
  let value: string | null = null;
  for (const entry of gitConfigEntries(text)) {
    if (entry.section === section.toLowerCase() && entry.subsection === subsection && entry.key === key.toLowerCase()) value = entry.value;
  }
  return value;
}

const SUBMODULE_IGNORE_VALUES = ["none", "untracked", "dirty", "all"] as const;
export type GitSubmoduleIgnore = (typeof SUBMODULE_IGNORE_VALUES)[number];

/** One `.gitmodules` section. `patch` is Workbench's `workbench-patch` key: the checkout-relative patch file of a patch-mode submodule. */
export interface GitSubmodule {
  name: string;
  /** Checkout-relative, forward slashes. */
  path: string;
  url: string | null;
  branch: string | null;
  ignore: GitSubmoduleIgnore | null;
  patch: string | null;
}

export namespace GitSubmodule {
  /** Whether the registering checkout records this submodule's HEAD moves as gitlinks: pinned commits-mode ones do. */
  export function recordsPins(submodule: GitSubmodule) {
    return !submodule.patch && submodule.ignore !== "all";
  }
}

function containedRelativePath(value: string | undefined) {
  const normalized = value?.trim().replace(/\\/gu, "/").replace(/^\.\/+|\/+$/gu, "");
  if (!normalized || path.posix.isAbsolute(normalized) || /^[A-Za-z]:/u.test(normalized)) return null;
  return normalized.split("/").some(part => !part || part === "." || part === "..") ? null : normalized;
}

async function readOptionalFile(filePath: string) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Submodules `.gitmodules` registers at `checkout`, in file order; the last value of each key wins, like Git. Sections
 * without a contained relative path are skipped, as Git refuses them. Malformed files throw.
 */
export async function readGitSubmodules(checkout: string): Promise<GitSubmodule[]> {
  const text = await readOptionalFile(path.join(checkout, ".gitmodules"));
  if (text === null) return [];
  const sections = new Map<string, Record<string, string>>();
  for (const entry of gitConfigEntries(text)) {
    if (entry.section !== "submodule" || entry.subsection === null) continue;
    sections.set(entry.subsection, { ...sections.get(entry.subsection), [entry.key]: entry.value });
  }
  return [...sections].flatMap(([name, values]) => {
    const submodulePath = containedRelativePath(values.path);
    if (!submodulePath) return [];
    const ignore = SUBMODULE_IGNORE_VALUES.find(value => value === values.ignore?.toLowerCase()) ?? null;
    return [{
      name, path: submodulePath, url: values.url ?? null, branch: values.branch ?? null, ignore,
      patch: containedRelativePath(values["workbench-patch"]),
    }];
  });
}
