/*
 * Exports:
 * - InstructionFile/InstructionFileGeneration: active instruction file and per-generation resolver contracts. Keywords: instructions, files, generation.
 * - InstructionSourceSpan/RenderedInstructionContent: rendered text provenance back to active source files.
 * - trimRenderedContent: trim rendered text while keeping its source spans aligned.
 * - InstructionRenderOptions: `strict` refuses unfilled prose slots and unused slot values instead of leaving them.
 * - fillInstructionSlots: replace runtime slots in an already-filtered instruction template with caller-supplied values.
 * - createInstructionFileGeneration: resolve root-bounded Markdown files, recursive `<link href="./x" />` imports outside code, globs,
 *   overrides, and opaque runtime slots, reading files live claims hold as accepted when given drafts; fails when the root
 *   is missing or a retired `{./x}` import remains, and reads files asynchronously so slow file opens never hold the event
 *   loop. Keywords: imports, glob, cycle, runtime, root.
 */

import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { InstructionDraftView } from "./instruction-drafts";
import { listMarkdownProseRanges } from "./markdown-code";

export interface InstructionFile {
  readonly absolutePath: string;
  readonly content: string;
  readonly key: string;
  readonly relativePath: string;
}

type InstructionSlots = Readonly<Record<string, string | null | undefined>>;

export interface InstructionRenderOptions {
  readonly strict?: boolean;
}

export interface InstructionFileGeneration {
  /** Whether this exact file exists, overrides aside. */
  exists(relativePath: string): Promise<boolean>;
  list(relativeDirectory: string): Promise<InstructionFile[]>;
  read(relativePath: string): Promise<InstructionFile>;
  render(relativePath: string, slots?: InstructionSlots, options?: InstructionRenderOptions): Promise<string>;
  renderWithSources(relativePath: string, slots?: InstructionSlots, options?: InstructionRenderOptions): Promise<RenderedInstructionContent>;
}

export interface InstructionSourceSpan {
  readonly absolutePath: string;
  readonly outputEnd: number;
  readonly outputStart: number;
  readonly sourceContent: string;
  readonly sourceStart: number;
}

export interface RenderedInstructionContent {
  readonly content: string;
  readonly sources: readonly InstructionSourceSpan[];
}

interface InstructionFileGenerationOptions {
  readonly rootPath: string;
  readonly scopeLabel: string;
  /** Files live claims hold, read as accepted; absent reads every file as saved. */
  readonly drafts?: InstructionDraftView | null;
}

/** Root-relative file access; the generation owns path normalisation and root bounds. */
interface InstructionFileReader {
  isFile(relativePath: string): Promise<boolean>;
  readText(relativePath: string): Promise<string>;
  /** File names directly inside the folder; empty when it is absent. */
  listFiles(relativeDirectory: string): Promise<string[]>;
}

/** Held files read as accepted: a held file acceptance lacks is absent, and a held deletion still reads. */
function withDrafts(files: InstructionFileReader, drafts: InstructionDraftView): InstructionFileReader {
  return {
    isFile: async relativePath => drafts.holds(relativePath) ? await drafts.readAccepted(relativePath) !== null : await files.isFile(relativePath),
    readText: async relativePath => {
      if (!drafts.holds(relativePath)) return await files.readText(relativePath);
      const accepted = await drafts.readAccepted(relativePath);
      if (accepted === null) throw new Error(`Instruction file is not accepted yet: ${relativePath}`);
      return accepted;
    },
    listFiles: async relativeDirectory => {
      const names = new Set(await files.listFiles(relativeDirectory));
      const held = drafts.heldUnder(relativeDirectory)
        .filter(heldPath => path.posix.dirname(heldPath) === (relativeDirectory || "."));
      for (const heldPath of held) {
        if (await drafts.readAccepted(heldPath) === null) names.delete(path.posix.basename(heldPath));
        else names.add(path.posix.basename(heldPath));
      }
      return [...names];
    },
  };
}

const MARKDOWN_SUFFIX = ".md";
const OVERRIDE_SUFFIX = ".override.md";
const TEMPLATE_SUFFIX = ".template.md";
const LINK_TAG = /<link\s+href="([^"\r\n]*)"\s*\/>/gu;
const RETIRED_IMPORT = /\{(\.\/[^{}\r\n]+)\}/u;
const RUNTIME_SLOT = /\{([a-z][a-z0-9 .-]*)\}/giu;

interface InstructionLink {
  readonly end: number;
  readonly href: string;
  readonly start: number;
}

/** Links in prose only: fenced and inline code show markup as examples. */
function findInstructionLinks(content: string): InstructionLink[] {
  const links: InstructionLink[] = [];
  for (const [start, end] of listMarkdownProseRanges(content)) {
    const prose = content.slice(start, end);
    const retired = RETIRED_IMPORT.exec(prose);
    if (retired) throw new Error(`Imports use <link href="${retired[1]}" />, not ${retired[0]}.`);
    for (const match of prose.matchAll(LINK_TAG)) {
      const href = match[1] ?? "";
      if (!href.startsWith("./")) throw new Error(`Instruction links need a relative href starting with ./: ${match[0]}`);
      links.push({ start: start + match.index, end: start + match.index + match[0].length, href });
    }
  }
  return links;
}

function isInsideRanges(ranges: ReadonlyArray<readonly [number, number]>, index: number) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

function sliceRenderedContent(rendered: RenderedInstructionContent, start: number, end: number): RenderedInstructionContent {
  return {
    content: rendered.content.slice(start, end),
    sources: rendered.sources.flatMap((source) => {
      const overlapStart = Math.max(source.outputStart, start);
      const overlapEnd = Math.min(source.outputEnd, end);
      if (overlapStart >= overlapEnd) return [];
      return [{
        ...source,
        outputEnd: overlapEnd - start,
        outputStart: overlapStart - start,
        sourceStart: source.sourceStart + overlapStart - source.outputStart,
      }];
    }),
  };
}

export function trimRenderedContent(rendered: RenderedInstructionContent): RenderedInstructionContent {
  const content = rendered.content.trim();
  const start = content ? rendered.content.indexOf(content) : 0;
  return sliceRenderedContent(rendered, start, start + content.length);
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelativePath(value: string) {
  const normalizedPath = path.posix.normalize(value.replaceAll("\\", "/").replace(/^\/+/u, ""));
  return normalizedPath === "." ? "" : normalizedPath;
}

function normalizeRuntimeSlot(value: string) {
  return value.trim().toLowerCase().replace(/\s+/gu, ".");
}

export function fillInstructionSlots(template: string, slots: Readonly<Record<string, string | null | undefined>>) {
  const normalizedSlots = new Map(
    Object.entries(slots).map(([key, value]) => [normalizeRuntimeSlot(key), value] as const),
  );
  return template.replace(RUNTIME_SLOT, (match, slot: string) => {
    const value = normalizedSlots.get(normalizeRuntimeSlot(slot));
    return value === null || value === undefined ? match : value;
  });
}

function getActiveFileKey(fileName: string) {
  if (!fileName.endsWith(MARKDOWN_SUFFIX)) return null;
  const withoutSuffix = fileName.endsWith(OVERRIDE_SUFFIX)
    ? fileName.slice(0, -OVERRIDE_SUFFIX.length)
    : fileName.slice(0, -MARKDOWN_SUFFIX.length);
  if (!withoutSuffix || `${withoutSuffix}${MARKDOWN_SUFFIX}`.endsWith(TEMPLATE_SUFFIX)) return null;
  return withoutSuffix.toLowerCase();
}

function getOverridePath(relativePath: string) {
  return relativePath.endsWith(OVERRIDE_SUFFIX)
    ? relativePath
    : `${relativePath.slice(0, -MARKDOWN_SUFFIX.length)}${OVERRIDE_SUFFIX}`;
}

function withMarkdownExtension(relativePath: string, scopeLabel: string) {
  const extension = path.posix.extname(relativePath);
  if (!extension) return `${relativePath}${MARKDOWN_SUFFIX}`;
  if (extension !== MARKDOWN_SUFFIX) {
    throw new Error(`Instruction imports in ${scopeLabel} must target Markdown files: ${relativePath}`);
  }
  return relativePath;
}

function formatImportFailure(message: string, chain: readonly string[]) {
  return new Error(`${message}\nImport chain: ${chain.join(" -> ")}`);
}

export async function createInstructionFileGeneration(
  options: InstructionFileGenerationOptions,
): Promise<InstructionFileGeneration> {
  const rootPath = path.resolve(options.rootPath);
  const realRootPath = await fs.realpath(rootPath);
  const activePaths = new Map<string, string>();
  const expandedContent = new Map<string, RenderedInstructionContent>();
  const files = new Map<string, InstructionFile>();
  const sourceMetadata = new Map<string, { contentStart: number; sourceContent: string }>();

  const resolveInsideRoot = (relativePath: string) => {
    const normalizedPath = normalizeRelativePath(relativePath);
    const absolutePath = path.resolve(rootPath, normalizedPath);
    if (absolutePath !== rootPath && !absolutePath.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error(`Instruction path escapes ${options.scopeLabel}: ${relativePath}`);
    }
    return { absolutePath, relativePath: normalizedPath };
  };

  const assertRealPathInsideRoot = async (absolutePath: string) => {
    const relativeRealPath = path.relative(realRootPath, await fs.realpath(absolutePath));
    if (
      relativeRealPath === ".."
      || relativeRealPath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativeRealPath)
    ) {
      throw new Error(`Instruction path escapes ${options.scopeLabel}: ${absolutePath}`);
    }
  };

  const disk: InstructionFileReader = {
    isFile: async relativePath => {
      try {
        const absolutePath = resolveInsideRoot(relativePath).absolutePath;
        const isFile = (await fs.stat(absolutePath)).isFile();
        if (isFile) await assertRealPathInsideRoot(absolutePath);
        return isFile;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    },
    readText: async relativePath => {
      const { absolutePath } = resolveInsideRoot(relativePath);
      await assertRealPathInsideRoot(absolutePath);
      return await fs.readFile(absolutePath, "utf8");
    },
    listFiles: async relativeDirectory => {
      const { absolutePath } = resolveInsideRoot(relativeDirectory);
      let entries: Dirent[];
      try {
        await assertRealPathInsideRoot(absolutePath);
        entries = await fs.readdir(absolutePath, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      return entries.filter(entry => entry.isFile()).map(entry => entry.name);
    },
  };
  const reader = options.drafts ? withDrafts(disk, options.drafts) : disk;

  const fileExists = async (relativePath: string) => await reader.isFile(resolveInsideRoot(relativePath).relativePath);

  const resolveActivePath = async (requestedPath: string) => {
    const normalizedRequest = withMarkdownExtension(normalizeRelativePath(requestedPath), options.scopeLabel);
    const cached = activePaths.get(normalizedRequest);
    if (cached) return cached;
    resolveInsideRoot(normalizedRequest);
    const overridePath = getOverridePath(normalizedRequest);
    const activePath = await fileExists(overridePath)
      ? overridePath
      : await fileExists(normalizedRequest)
        ? normalizedRequest
        : null;
    if (!activePath) {
      throw new Error(`Instruction file does not exist in ${options.scopeLabel}: ${normalizedRequest}`);
    }
    activePaths.set(normalizedRequest, activePath);
    return activePath;
  };

  const readExactFile = async (relativePath: string) => {
    const normalizedPath = normalizeRelativePath(relativePath);
    const cached = files.get(normalizedPath);
    if (cached) return cached;
    const { absolutePath } = resolveInsideRoot(normalizedPath);
    const sourceContent = (await reader.readText(normalizedPath)).replace(/\r\n?/gu, "\n");
    const content = sourceContent.trim();
    const file: InstructionFile = {
      absolutePath,
      content,
      key: getActiveFileKey(path.posix.basename(normalizedPath))
        ?? path.posix.basename(normalizedPath, MARKDOWN_SUFFIX).toLowerCase(),
      relativePath: normalizedPath,
    };
    files.set(normalizedPath, file);
    sourceMetadata.set(normalizedPath, {
      contentStart: content ? sourceContent.indexOf(content) : 0,
      sourceContent,
    });
    return file;
  };

  const read = async (relativePath: string) => await readExactFile(await resolveActivePath(relativePath));

  const list = async (relativeDirectory: string) => {
    const normalizedDirectory = normalizeRelativePath(relativeDirectory).replace(/\/+$/u, "");
    resolveInsideRoot(normalizedDirectory);
    const activeEntries = new Map<string, { fileName: string; override: boolean }>();
    for (const fileName of await reader.listFiles(normalizedDirectory)) {
      const key = getActiveFileKey(fileName);
      if (!key) continue;
      const override = fileName.endsWith(OVERRIDE_SUFFIX);
      const existing = activeEntries.get(key);
      if (!existing || override || (!existing.override && compareText(fileName, existing.fileName) < 0)) {
        activeEntries.set(key, { fileName, override });
      }
    }

    return await Promise.all(Array.from(activeEntries.entries())
      .sort(([left], [right]) => compareText(left, right))
      .map(async ([, entry]) => await readExactFile(path.posix.join(normalizedDirectory, entry.fileName))));
  };

  const resolveImportPath = (sourcePath: string, importPath: string, chain: readonly string[]) => {
    const resolvedPath = path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), importPath));
    if (resolvedPath === ".." || resolvedPath.startsWith("../") || path.posix.isAbsolute(resolvedPath)) {
      throw formatImportFailure(
        `Instruction import escapes ${options.scopeLabel}: ${importPath}`,
        [...chain, importPath],
      );
    }
    return resolvedPath;
  };

  const expandFile = async (file: InstructionFile, chain: readonly string[]): Promise<RenderedInstructionContent> => {
    if (chain.includes(file.relativePath)) {
      throw formatImportFailure(
        `Instruction import cycle detected in ${options.scopeLabel}.`,
        [...chain, file.relativePath],
      );
    }
    const cached = expandedContent.get(file.relativePath);
    if (cached !== undefined) return cached;
    const nextChain = [...chain, file.relativePath];
    const metadata = sourceMetadata.get(file.relativePath);
    if (!metadata) throw new Error(`Instruction source metadata is unavailable: ${file.relativePath}`);
    let output = "";
    const sources: InstructionSourceSpan[] = [];
    let cursor = 0;
    const appendSource = (start: number, end: number) => {
      if (start >= end) return;
      const outputStart = output.length;
      output += file.content.slice(start, end);
      sources.push({
        absolutePath: file.absolutePath,
        outputEnd: output.length,
        outputStart,
        sourceContent: metadata.sourceContent,
        sourceStart: metadata.contentStart + start,
      });
    };
    const appendRendered = (rendered: RenderedInstructionContent) => {
      const outputStart = output.length;
      output += rendered.content;
      sources.push(...rendered.sources.map((source) => ({
        ...source,
        outputEnd: outputStart + source.outputEnd,
        outputStart: outputStart + source.outputStart,
      })));
    };
    let links: InstructionLink[];
    try {
      links = findInstructionLinks(file.content);
    } catch (error) {
      throw formatImportFailure(error instanceof Error ? error.message : String(error), nextChain);
    }
    for (const { start: matchIndex, end: matchEnd, href: importPath } of links) {
      appendSource(cursor, matchIndex);
      const resolvedPath = resolveImportPath(file.relativePath, importPath, nextChain);
      try {
        if (resolvedPath.endsWith("/*")) {
          const importedFiles = await list(resolvedPath.slice(0, -2));
          if (!importedFiles.length) {
            throw new Error(`Instruction glob is empty in ${options.scopeLabel}: ${importPath}`);
          }
          for (const [index, importedFile] of importedFiles.entries()) {
            if (index > 0) output += "\n\n";
            appendRendered(await expandFile(importedFile, nextChain));
          }
        } else {
          appendRendered(await expandFile(await read(resolvedPath), nextChain));
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("\nImport chain:")) throw error;
        throw formatImportFailure(
          error instanceof Error ? error.message : String(error),
          [...nextChain, resolvedPath],
        );
      }
      cursor = matchEnd;
    }
    appendSource(cursor, file.content.length);
    const expanded = { content: output, sources };
    expandedContent.set(file.relativePath, expanded);
    return expanded;
  };

  const renderWithSources = async (
    relativePath: string,
    slots: InstructionSlots = {},
    options: InstructionRenderOptions = {},
  ): Promise<RenderedInstructionContent> => {
    const normalizedSlots = new Map(
      Object.entries(slots).map(([key, value]) => [normalizeRuntimeSlot(key), value] as const),
    );
    const expanded = await expandFile(await read(relativePath), []);
    if (options.strict) assertSlotsMatch(relativePath, expanded.content, normalizedSlots);
    let output = "";
    const sources: InstructionSourceSpan[] = [];
    let cursor = 0;
    const appendRendered = (rendered: RenderedInstructionContent) => {
      const outputStart = output.length;
      output += rendered.content;
      sources.push(...rendered.sources.map((source) => ({
        ...source,
        outputEnd: outputStart + source.outputEnd,
        outputStart: outputStart + source.outputStart,
      })));
    };
    for (const match of expanded.content.matchAll(RUNTIME_SLOT)) {
      const matchIndex = match.index;
      const slot = match[1];
      if (matchIndex === undefined || !slot) continue;
      const value = normalizedSlots.get(normalizeRuntimeSlot(slot));
      if (value === null || value === undefined) continue;
      appendRendered(sliceRenderedContent(expanded, cursor, matchIndex));
      output += value;
      cursor = matchIndex + match[0].length;
    }
    appendRendered(sliceRenderedContent(expanded, cursor, expanded.content.length));
    return { content: output, sources };
  };

  const assertSlotsMatch = (relativePath: string, content: string, slots: ReadonlyMap<string, string | null | undefined>) => {
    const prose = listMarkdownProseRanges(content);
    const used = new Set<string>();
    const unfilled = new Set<string>();
    for (const match of content.matchAll(RUNTIME_SLOT)) {
      const slot = normalizeRuntimeSlot(match[1] ?? "");
      if (slots.get(slot) !== null && slots.get(slot) !== undefined) used.add(slot);
      else if (isInsideRanges(prose, match.index)) unfilled.add(match[0]);
    }
    const unused = [...slots.keys()].filter(slot => !used.has(slot));
    const problems = [
      ...[...unfilled].map(slot => `${slot} has no value`),
      ...unused.map(slot => `${slot} is never used`),
    ];
    if (problems.length) {
      throw new Error(`Slots in ${options.scopeLabel} ${relativePath} do not match:\n- ${problems.join("\n- ")}`);
    }
  };

  const render: InstructionFileGeneration["render"] = async (relativePath, slots, renderOptions) => (
    (await renderWithSources(relativePath, slots, renderOptions)).content
  );

  return { exists: fileExists, list, read, render, renderWithSources };
}
