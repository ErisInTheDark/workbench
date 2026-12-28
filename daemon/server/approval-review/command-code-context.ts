/*
 * Exports:
 * - ReviewCodeFile: one file or package script an action reaches, with how many hops from the action it sits and its minified text.
 * - commandWords: the words of a shell command with quotes and operators stripped, for spotting paths; never for running anything.
 * - collectCommandCode: the code an action would run or touch: files its words name, package scripts it calls (and files those name),
 *   then their JS/TS imports, minified and filled shallowest first within a token budget.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build, transform, type Loader, type Plugin } from "esbuild";
import Gpt5TextTokens from "../lib/workbench/commands/gpt-5-text-tokens";

// A type, not an interface, so it stays assignable to JSON state.
export type ReviewCodeFile = {
  path: string;
  depth: number;
  text: string;
};

const MAX_FILE_BYTES = 512 * 1024;
const MAX_SCRIPT_DEPTH = 3;
const SCRIPT_RUNNERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const RUN_WORDS = new Set(["run", "run-script"]);
const LOADERS: Readonly<Record<string, Loader>> = {
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx",
};

export function commandWords(command: string) {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'|&;<>()]+)/gu)]
    .map(match => (match[1] ?? match[2] ?? match[3]!).replace(/^@|^--?[\w-]+=/u, ""))
    .filter(Boolean);
}

function expandHome(word: string) {
  return word
    .replace(/^~(?=[\\/]|$)/u, os.homedir())
    .replace(/^\$(?:HOME|env:USERPROFILE|env:HOME)(?=[\\/]|$)/iu, os.homedir())
    .replace(/^%USERPROFILE%/iu, os.homedir());
}

async function existingFile(word: string, cwd: string) {
  if (/^[a-z][\w+.-]*:\/\//iu.test(word) || word.length > 1024) return null;
  const candidate = path.resolve(cwd, expandHome(word));
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

async function nearestPackageScripts(cwd: string) {
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const file = path.join(directory, "package.json");
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
      const scripts = parsed && typeof parsed === "object" && "scripts" in parsed ? parsed.scripts : null;
      if (scripts && typeof scripts === "object") {
        const entries = Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string");
        return { file, directory, scripts: new Map(entries) };
      }
    } catch {
      // No readable package.json here; keep walking up.
    }
    if (path.dirname(directory) === directory) return null;
  }
}

/** `pnpm test`, `npm run build -- x`, `yarn lint`: the script name a runner word starts, if any. */
function scriptNames(words: readonly string[]) {
  const names: string[] = [];
  words.forEach((word, index) => {
    if (!SCRIPT_RUNNERS.has(path.basename(word).replace(/\.(?:cmd|exe|ps1)$/iu, "").toLowerCase())) return;
    let next = index + 1;
    while (words[next]?.startsWith("-")) next += 1;
    if (RUN_WORDS.has(words[next] ?? "")) next += 1;
    if (words[next]) names.push(words[next]!);
  });
  return names;
}

interface Reached { file: string; label: string; depth: number; text: string | null }

/** Files named by words, and package scripts the words call, recursively through those scripts' own words. */
async function reachFromWords(words: readonly string[], cwd: string, depth: number, seen: Set<string>, signal: AbortSignal): Promise<Reached[]> {
  const reached: Reached[] = [];
  for (const word of words) {
    const file = await existingFile(word, cwd);
    if (file && !seen.has(file)) {
      seen.add(file);
      reached.push({ file, label: file, depth, text: null });
    }
  }
  signal.throwIfAborted();
  const names = scriptNames(words);
  const scripts = names.length && depth < MAX_SCRIPT_DEPTH ? await nearestPackageScripts(cwd) : null;
  for (const name of names) {
    const script = scripts?.scripts.get(name);
    const key = `${scripts?.file}#${name}`;
    if (!scripts || script === undefined || seen.has(key)) continue;
    seen.add(key);
    reached.push({ file: key, label: `${scripts.file}#scripts.${name}`, depth, text: script });
    reached.push(...await reachFromWords(commandWords(script), scripts.directory, depth + 1, seen, signal));
  }
  return reached;
}

/** Resolve imports like Node and TypeScript would, but stop at packages and non-code files. */
const LOCAL_CODE_ONLY: Plugin = {
  name: "review-local-code-only",
  setup(context) {
    // esbuild filters are Go regular expressions, which reject the `u` flag.
    context.onResolve({ filter: /.*/ }, async args => {
      if (args.kind === "entry-point" || args.pluginData === LOCAL_CODE_ONLY) return undefined;
      const resolved = await context.resolve(args.path, {
        kind: args.kind, resolveDir: args.resolveDir, importer: args.importer, pluginData: LOCAL_CODE_ONLY,
      });
      const local = !resolved.errors.length && !resolved.external && resolved.path
        && !/[\\/]node_modules[\\/]/u.test(resolved.path) && path.extname(resolved.path) in LOADERS;
      return local ? resolved : { path: args.path, external: true };
    });
  },
};

/** Every local JS/TS file the entries import, with its shortest import distance from them. */
async function importDepths(entries: ReadonlyMap<string, number>, signal: AbortSignal) {
  const depths = new Map(entries);
  const roots = [...entries.keys()].filter(file => path.extname(file) in LOADERS);
  if (!roots.length) return depths;
  const workingDir = path.dirname(roots[0]!);
  const result = await build({
    entryPoints: roots, bundle: true, write: false, metafile: true, outdir: path.join(os.tmpdir(), "workbench-review-unwritten"),
    absWorkingDir: workingDir, platform: "node", format: "esm", logLevel: "silent", plugins: [LOCAL_CODE_ONLY],
  });
  signal.throwIfAborted();
  const inputs = result.metafile.inputs;
  const absolute = (key: string) => path.resolve(workingDir, key);
  const imports = new Map(Object.entries(inputs).map(([key, input]) => [
    absolute(key), input.imports.filter(entry => !entry.external).map(entry => absolute(entry.path)),
  ]));
  const queue = roots.filter(root => imports.has(root));
  while (queue.length) {
    const file = queue.shift()!;
    for (const imported of imports.get(file) ?? []) {
      if (depths.has(imported)) continue;
      depths.set(imported, depths.get(file)! + 1);
      queue.push(imported);
    }
  }
  return depths;
}

async function minified(file: string) {
  const buffer = await fs.readFile(file);
  if (buffer.length > MAX_FILE_BYTES) return `(${buffer.length} bytes, too large to include)`;
  if (buffer.includes(0)) return "(binary)";
  const source = buffer.toString("utf8");
  const loader = LOADERS[path.extname(file).toLowerCase()];
  if (loader) {
    try {
      return (await transform(source, { loader, minifyWhitespace: true, legalComments: "none", logLevel: "silent" })).code.trim();
    } catch {
      // Unparseable code still reads as text.
    }
  }
  return source.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).join("\n");
}

function displayPath(file: string, cwd: string) {
  const relative = path.relative(cwd, file);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.replaceAll("\\", "/") : file;
}

/**
 * Words are a command's (from `commandWords`) or an action's paths. Files that fail to read, and import graphs esbuild cannot build,
 * leave only what could be read: context never fails a review.
 */
export async function collectCommandCode(
  start: { words: readonly string[]; cwd: string }, budget: number, signal: AbortSignal,
): Promise<ReviewCodeFile[]> {
  const reached = await reachFromWords(start.words, start.cwd, 0, new Set(), signal);
  const files = new Map(reached.filter(entry => entry.text === null).map(entry => [entry.file, entry.depth]));
  let depths = files;
  try {
    depths = await importDepths(files, signal);
  } catch (error) {
    if (signal.aborted) throw error;
  }
  const candidates = [
    ...reached.filter(entry => entry.text !== null),
    ...[...depths].map(([file, depth]): Reached => ({ file, label: file, depth, text: null })),
  ].sort((a, b) => a.depth - b.depth);
  const out: ReviewCodeFile[] = [];
  let left = budget;
  for (const candidate of candidates) {
    if (left <= 0) break;
    signal.throwIfAborted();
    let text: string;
    try {
      text = candidate.text ?? await minified(candidate.file);
    } catch {
      continue;
    }
    const tokens = Gpt5TextTokens.count(text);
    if (tokens > left) text = Gpt5TextTokens.clip(text, left);
    left -= Math.min(tokens, left);
    out.push({ path: displayPath(candidate.label, start.cwd), depth: candidate.depth, text });
  }
  return out;
}
