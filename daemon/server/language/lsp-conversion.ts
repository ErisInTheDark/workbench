/*
 * Exports:
 * - ProjectPaths: between project file paths and the file URIs a language server speaks, for one project's roots.
 * - createProjectPaths: the mapping for a resolved project.
 * - diagnosticKey: the observation key of a converted diagnostic.
 * - LSP-to-Workbench conversions for every language feature: diagnostics, locations, hover, completion, symbols, code
 *   actions, workspace edits, commands, code lenses, inlay hints, rename, auto insert, search and `.dx` server commands.
 * - toServerCommand: a Workbench server command as the `workspace/executeCommand` params it came from.
 * Every value from the server is conformed first; an unreadable entry drops only itself.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import {
  COMPLETION_KINDS, SYMBOL_KINDS,
  type LanguageCodeAction, type LanguageCodeLens, type LanguageCommand, type LanguageCompletionList, type LanguageDiagnostic,
  type LanguageHover, type LanguageInlayHint, type LanguageLocation, type LanguagePrepareRename, type LanguageSearch,
  type LanguageServerCommand, type LanguageSymbol, type LanguageWorkspaceEdit, type SnippetEdit, type TextEdit, type TextPosition,
  type TextRange,
} from "workbench-shared/workbench/language/project-language";
import { rangeText, wordRangeAt } from "workbench-shared/workbench/language/text-edits";
import { formatWorkspaceQualifiedPath, resolveProjectFilePath, type ResolvedProject } from "../lib/project";

export interface ProjectPaths {
  readonly roots: readonly string[];
  toUri(projectPath: string): string;
  absolute(projectPath: string): string;
  /** Null for URIs that are not files. */
  fromUri(uri: string): { path: string; external: boolean } | null;
}

const samePathCase = process.platform === "win32" || process.platform === "darwin";
const comparable = (value: string) => samePathCase ? value.toLowerCase() : value;

export function createProjectPaths(project: ResolvedProject): ProjectPaths {
  const roots = [...project.roots].sort((a, b) => b.root.length - a.root.length);
  return {
    roots: project.roots.map(root => root.root),
    absolute: projectPath => resolveProjectFilePath(project, projectPath).absolutePath,
    toUri: projectPath => pathToFileURL(resolveProjectFilePath(project, projectPath).absolutePath).href,
    fromUri: uri => {
      let absolute: string;
      try { absolute = fileURLToPath(uri); } catch { return null; }
      for (const root of roots) {
        const relative = path.relative(comparable(root.root), comparable(absolute));
        if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
        const exact = absolute.slice(absolute.length - relative.length).replaceAll("\\", "/");
        return { path: project.kind === "workspace" ? formatWorkspaceQualifiedPath(root.id, exact) : exact, external: false };
      }
      return { path: absolute, external: true };
    },
  };
}

const PositionSchema = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() });
const RangeSchema = z.object({ start: PositionSchema, end: PositionSchema });
const LspTextEditSchema = z.object({ range: RangeSchema, newText: z.string() });
const MarkupSchema = z.union([
  z.string(),
  z.object({ kind: z.string(), value: z.string() }),
  z.object({ language: z.string(), value: z.string() }),
]);
const LspCommandSchema = z.object({ title: z.string().default(""), command: z.string().min(1), arguments: z.array(z.json()).optional() });
const LspLocationSchema = z.object({ uri: z.string(), range: RangeSchema });
const LspLocationLinkSchema = z.object({ targetUri: z.string(), targetRange: RangeSchema, targetSelectionRange: RangeSchema.optional() });
const LspDiagnosticSchema = z.object({
  range: RangeSchema,
  severity: z.number().int().min(1).max(4).optional(),
  code: z.union([z.string(), z.number()]).optional(),
  codeDescription: z.object({ href: z.string() }).optional(),
  source: z.string().optional(),
  message: z.string(),
  tags: z.array(z.number().int()).optional(),
  relatedInformation: z.array(z.object({ location: LspLocationSchema, message: z.string() })).optional(),
});
const LspWorkspaceEditSchema = z.object({
  changes: z.record(z.string(), z.array(LspTextEditSchema)).optional(),
  documentChanges: z.array(z.union([
    z.object({ textDocument: z.object({ uri: z.string() }), edits: z.array(z.object({
      range: RangeSchema, newText: z.string().optional(), snippet: z.object({ value: z.string() }).optional(),
    })) }),
    z.object({ kind: z.literal("create"), uri: z.string() }),
    z.object({ kind: z.literal("rename"), oldUri: z.string(), newUri: z.string() }),
    z.object({ kind: z.literal("delete"), uri: z.string() }),
  ])).optional(),
});

function conform<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> | null {
  const conformed = conformToZodSchema(schema, value);
  return conformed.success ? conformed.data : null;
}

function conformList<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema>[] {
  return Array.isArray(value) ? value.flatMap(item => { const read = conform(schema, item); return read === null ? [] : [read]; }) : [];
}

const range = (value: z.infer<typeof RangeSchema>): TextRange => ({
  start: { line: value.start.line, character: value.start.character },
  end: { line: value.end.line, character: value.end.character },
});
const textEdit = (value: z.infer<typeof LspTextEditSchema>): TextEdit => ({ range: range(value.range), text: value.newText });

export function toMarkdown(value: unknown): string {
  const read = (item: unknown): string => {
    const markup = conform(MarkupSchema, item);
    if (markup === null) return "";
    if (typeof markup === "string") return markup;
    return "language" in markup ? `\`\`\`${markup.language}\n${markup.value}\n\`\`\`` : markup.value;
  };
  return (Array.isArray(value) ? value.map(read) : [read(value)]).filter(Boolean).join("\n\n");
}

const SEVERITIES = ["error", "warning", "information", "hint"] as const;

export function diagnosticKey(diagnostic: Omit<LanguageDiagnostic, "key">) {
  return createHash("sha1").update(JSON.stringify([diagnostic.range, diagnostic.severity, diagnostic.code, diagnostic.source,
    diagnostic.message])).digest("base64url");
}

function location(paths: ProjectPaths, uri: string, at: z.infer<typeof RangeSchema>): LanguageLocation | null {
  const file = paths.fromUri(uri);
  return file ? { ...file, range: range(at) } : null;
}

/** Identical diagnostics keep one copy: observations key them. */
export function toDiagnostics(paths: ProjectPaths, value: unknown): LanguageDiagnostic[] {
  const seen = new Set<string>();
  return conformList(LspDiagnosticSchema, value).map(item => {
    const diagnostic: Omit<LanguageDiagnostic, "key"> = {
      range: range(item.range),
      severity: SEVERITIES[(item.severity ?? 1) - 1]!,
      message: item.message,
      code: item.code === undefined ? null : String(item.code),
      codeHref: item.codeDescription?.href ?? null,
      source: item.source ?? null,
      tags: (item.tags ?? []).flatMap(tag => tag === 1 ? ["unnecessary" as const] : tag === 2 ? ["deprecated" as const] : []),
      related: (item.relatedInformation ?? []).flatMap(related => {
        const at = location(paths, related.location.uri, related.location.range);
        return at ? [{ location: at, message: related.message }] : [];
      }),
    };
    return { key: diagnosticKey(diagnostic), ...diagnostic };
  }).filter(diagnostic => !seen.has(diagnostic.key) && Boolean(seen.add(diagnostic.key)));
}

/** Locations, location links, or one of either. */
export function toLocations(paths: ProjectPaths, value: unknown): LanguageLocation[] {
  const items = Array.isArray(value) ? value : value ? [value] : [];
  return items.flatMap(item => {
    const link = conform(LspLocationLinkSchema, item);
    if (link) return location(paths, link.targetUri, link.targetSelectionRange ?? link.targetRange) ?? [];
    const plain = conform(LspLocationSchema, item);
    return plain ? location(paths, plain.uri, plain.range) ?? [] : [];
  });
}

export function toHover(value: unknown): LanguageHover | null {
  const hover = conform(z.object({ contents: z.unknown(), range: RangeSchema.optional() }), value);
  const markdown = hover ? toMarkdown(hover.contents) : "";
  return hover && markdown ? { markdown, range: hover.range ? range(hover.range) : null } : null;
}

const CLIENT_COMMANDS = { rename: "dxlint.renamePlaceholder", showLocations: "dxlint.showLocations" } as const;

/** dxlint's client commands become editor actions; others run on the server. */
export function toCommand(paths: ProjectPaths, value: unknown): LanguageCommand | null {
  const command = conform(LspCommandSchema, value);
  if (!command) return null;
  const args = command.arguments ?? [];
  if (command.command === CLIENT_COMMANDS.rename || command.command === CLIENT_COMMANDS.showLocations) {
    const file = typeof args[0] === "string" ? paths.fromUri(args[0]) : null;
    const position = conform(PositionSchema, args[1]);
    if (!file || file.external || !position) return null;
    return command.command === CLIENT_COMMANDS.rename
      ? { kind: "rename", path: file.path, position }
      : { kind: "showLocations", path: file.path, position, locations: toLocations(paths, args[2]) };
  }
  return { kind: "server", title: command.title, command: command.command, arguments: args };
}

export function toServerCommand(command: Extract<LanguageCommand, { kind: "server" }>) {
  return { command: command.command, arguments: command.arguments };
}

const CompletionItemSchema = z.object({
  label: z.string(),
  kind: z.number().int().optional(),
  detail: z.string().optional(),
  documentation: z.unknown().optional(),
  sortText: z.string().optional(),
  filterText: z.string().optional(),
  preselect: z.boolean().optional(),
  insertText: z.string().optional(),
  insertTextFormat: z.number().int().optional(),
  textEdit: z.union([
    LspTextEditSchema,
    z.object({ newText: z.string(), insert: RangeSchema, replace: RangeSchema }),
  ]).optional(),
  textEditText: z.string().optional(),
  additionalTextEdits: z.array(LspTextEditSchema).optional(),
  command: z.unknown().optional(),
});
const CompletionDefaultsSchema = z.object({
  editRange: z.union([RangeSchema, z.object({ insert: RangeSchema, replace: RangeSchema })]).optional(),
  insertTextFormat: z.number().int().optional(),
});

const SNIPPET_FORMAT = 2;

/** `text` and `position` place items that name no range: the word being typed, as editors do. */
export function toCompletionList(paths: ProjectPaths, value: unknown, text: string, position: TextPosition): LanguageCompletionList {
  const list = Array.isArray(value) ? { isIncomplete: false, items: value, itemDefaults: undefined }
    : conform(z.object({ isIncomplete: z.boolean().default(false), items: z.array(z.unknown()), itemDefaults: z.unknown().optional() }), value);
  if (!list) return { incomplete: false, items: [] };
  const defaults = conform(CompletionDefaultsSchema, list.itemDefaults ?? {}) ?? {};
  const defaultRange = defaults.editRange ? range("insert" in defaults.editRange ? defaults.editRange.insert : defaults.editRange)
    : wordRangeAt(text, position);
  return {
    incomplete: list.isIncomplete,
    items: conformList(CompletionItemSchema, list.items).map(item => {
      const edit: SnippetEdit = item.textEdit
        ? { range: range("range" in item.textEdit ? item.textEdit.range : item.textEdit.insert), text: item.textEdit.newText, snippet: false }
        : { range: defaultRange, text: item.textEditText ?? item.insertText ?? item.label, snippet: false };
      edit.snippet = (item.insertTextFormat ?? defaults.insertTextFormat) === SNIPPET_FORMAT;
      return {
        label: item.label,
        kind: item.kind ? COMPLETION_KINDS[item.kind - 1] ?? null : null,
        detail: item.detail ?? null,
        documentation: item.documentation === undefined ? null : toMarkdown(item.documentation) || null,
        edit,
        additionalEdits: (item.additionalTextEdits ?? []).map(textEdit),
        sortText: item.sortText ?? null,
        filterText: item.filterText ?? null,
        preselect: item.preselect ?? false,
        command: item.command === undefined ? null : toCommand(paths, item.command),
      };
    }),
  };
}

const symbolKind = (kind: number) => SYMBOL_KINDS[kind - 1] ?? "object";
const DocumentSymbolSchema = z.object({
  name: z.string(), detail: z.string().optional(), kind: z.number().int(), range: RangeSchema, selectionRange: RangeSchema,
  children: z.array(z.unknown()).optional(),
});
const SymbolInformationSchema = z.object({ name: z.string(), kind: z.number().int(), location: LspLocationSchema });

export function toSymbols(value: unknown): LanguageSymbol[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): LanguageSymbol[] => {
    const symbol = conform(DocumentSymbolSchema, item);
    if (symbol) return [{
      name: symbol.name, detail: symbol.detail ?? null, kind: symbolKind(symbol.kind),
      range: range(symbol.range), selectionRange: range(symbol.selectionRange), children: toSymbols(symbol.children ?? []),
    }];
    const information = conform(SymbolInformationSchema, item);
    return information ? [{
      name: information.name, detail: null, kind: symbolKind(information.kind),
      range: range(information.location.range), selectionRange: range(information.location.range), children: [],
    }] : [];
  });
}

/** Deleting files is not offered by Workbench edits; such changes are left out and reported in `skipped`. */
export function toWorkspaceEdit(paths: ProjectPaths, value: unknown): { edit: LanguageWorkspaceEdit; skipped: number } | null {
  const lsp = conform(LspWorkspaceEditSchema, value);
  if (!lsp) return null;
  const files = new Map<string, LanguageWorkspaceEdit["files"][number]>();
  const renames: LanguageWorkspaceEdit["renames"] = [];
  let skipped = 0;
  const fileFor = (uri: string) => {
    const file = paths.fromUri(uri);
    if (!file) return null;
    let entry = files.get(file.path);
    if (!entry) files.set(file.path, entry = { ...file, edits: [] });
    return entry;
  };
  for (const [uri, edits] of Object.entries(lsp.changes ?? {})) {
    const entry = fileFor(uri);
    if (entry) entry.edits.push(...edits.map(edit => ({ ...textEdit(edit), snippet: false })));
    else skipped += 1;
  }
  for (const change of lsp.documentChanges ?? []) {
    if ("textDocument" in change) {
      const entry = fileFor(change.textDocument.uri);
      if (!entry) { skipped += 1; continue; }
      for (const edit of change.edits) {
        entry.edits.push(edit.snippet
          ? { range: range(edit.range), text: edit.snippet.value, snippet: true }
          : { range: range(edit.range), text: edit.newText ?? "", snippet: false });
      }
    } else if (change.kind === "create") {
      if (!fileFor(change.uri)) skipped += 1;
    } else if (change.kind === "rename") {
      const from = paths.fromUri(change.oldUri), to = paths.fromUri(change.newUri);
      if (from && to && !from.external && !to.external) renames.push({ from: from.path, to: to.path });
      else skipped += 1;
    } else {
      skipped += 1;
    }
  }
  return { edit: { files: [...files.values()], renames }, skipped };
}

const LspCodeActionSchema = z.object({
  title: z.string(),
  kind: z.string().optional(),
  isPreferred: z.boolean().optional(),
  diagnostics: z.array(z.unknown()).optional(),
  edit: z.unknown().optional(),
  command: z.unknown().optional(),
  disabled: z.object({ reason: z.string() }).optional(),
  data: z.unknown().optional(),
});

/**
 * `remember` keeps an action whose edit the server resolves later and returns its id; `resolvable` is whether the server
 * resolves actions at all.
 */
export function toCodeActions(paths: ProjectPaths, value: unknown, resolvable: boolean, remember: (raw: unknown) => string): LanguageCodeAction[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): LanguageCodeAction[] => {
    const action = toCodeAction(paths, item, resolvable, remember);
    return action ? [action] : [];
  });
}

export function toCodeAction(paths: ProjectPaths, item: unknown, resolvable: boolean, remember: (raw: unknown) => string): LanguageCodeAction | null {
  const bare = conform(LspCommandSchema, item);
  if (bare && !(typeof item === "object" && item !== null && "edit" in item)) {
    const command = toCommand(paths, bare);
    return command ? {
      title: bare.title, kind: null, preferred: false, fixes: [], edit: null, command, resolveId: null, disabled: null,
    } : null;
  }
  const action = conform(LspCodeActionSchema, item);
  if (!action) return null;
  const edit = action.edit === undefined ? null : toWorkspaceEdit(paths, action.edit)?.edit ?? null;
  return {
    title: action.title,
    kind: action.kind ?? null,
    preferred: action.isPreferred ?? false,
    fixes: toDiagnostics(paths, action.diagnostics ?? []).map(diagnostic => diagnostic.key),
    edit,
    command: action.command === undefined ? null : toCommand(paths, action.command),
    resolveId: !edit && resolvable ? remember(item) : null,
    disabled: action.disabled?.reason ?? null,
  };
}

export function toCodeLenses(paths: ProjectPaths, value: unknown): LanguageCodeLens[] {
  return conformList(z.object({ range: RangeSchema, command: z.unknown().optional() }), value).map(lens => ({
    range: range(lens.range), command: lens.command === undefined ? null : toCommand(paths, lens.command),
  }));
}

export function toInlayHints(value: unknown): LanguageInlayHint[] {
  return conformList(z.object({
    position: PositionSchema,
    label: z.union([z.string(), z.array(z.object({ value: z.string() }))]),
    kind: z.number().int().optional(),
    paddingLeft: z.boolean().optional(),
    paddingRight: z.boolean().optional(),
    tooltip: z.unknown().optional(),
  }), value).map(hint => ({
    position: { line: hint.position.line, character: hint.position.character },
    label: typeof hint.label === "string" ? hint.label : hint.label.map(part => part.value).join(""),
    kind: hint.kind === 1 ? "type" : hint.kind === 2 ? "parameter" : null,
    paddingLeft: hint.paddingLeft ?? false,
    paddingRight: hint.paddingRight ?? false,
    tooltip: hint.tooltip === undefined ? null : toMarkdown(hint.tooltip) || null,
  }));
}

/** A bare range takes its placeholder from the text; `defaultBehavior` uses the word at `position`. */
export function toPrepareRename(value: unknown, text: string, position: TextPosition): LanguagePrepareRename | null {
  const bare = conform(RangeSchema, value);
  if (bare) return { range: range(bare), placeholder: rangeText(text, range(bare)) };
  const placed = conform(z.object({ range: RangeSchema, placeholder: z.string() }), value);
  if (placed) return { range: range(placed.range), placeholder: placed.placeholder };
  if (conform(z.object({ defaultBehavior: z.boolean() }), value)?.defaultBehavior) {
    const word = wordRangeAt(text, position);
    return { range: word, placeholder: rangeText(text, word) };
  }
  return null;
}

export function toAutoInsert(value: unknown): SnippetEdit | null {
  const found = conform(z.object({ _vs_textEdit: LspTextEditSchema, _vs_textEditFormat: z.number().int().optional() }), value);
  return found ? { ...textEdit(found._vs_textEdit), snippet: found._vs_textEditFormat === SNIPPET_FORMAT } : null;
}

export function toSearch(paths: ProjectPaths, value: unknown): LanguageSearch {
  const answer = conform(z.object({
    items: z.array(z.unknown()).default([]),
    errors: z.array(z.string()).default([]),
    notes: z.array(z.string()).default([]),
    prefixes: z.array(z.object({ prefix: z.string(), title: z.string().default(""), default: z.boolean().default(false) })).default([]),
  }), value ?? {});
  if (!answer) return { items: [], errors: [], notes: [], prefixes: [] };
  return {
    items: conformList(z.object({
      uri: z.string(), range: RangeSchema,
      row: z.object({ icon: z.string().optional(), label: z.string().optional(), description: z.string().optional(), detail: z.string().optional() }).default({}),
    }), answer.items).flatMap(item => {
      const at = location(paths, item.uri, item.range);
      return at ? [{
        location: at, icon: item.row.icon ?? null, label: item.row.label ?? "", description: item.row.description ?? null,
        detail: item.row.detail ?? null,
      }] : [];
    }),
    errors: answer.errors,
    notes: answer.notes,
    prefixes: answer.prefixes,
  };
}

export function toServerCommands(value: unknown): LanguageServerCommand[] {
  return conformList(z.object({ title: z.string(), sourceAction: z.string().min(1).optional(), locations: z.string().min(1).optional() }), value)
    .flatMap((command): LanguageServerCommand[] => command.sourceAction
      ? [{ title: command.title, action: { kind: "sourceAction", codeActionKind: command.sourceAction } }]
      : command.locations ? [{ title: command.title, action: { kind: "locations", method: command.locations } }] : []);
}

export function toTextEdits(value: unknown): TextEdit[] {
  return conformList(LspTextEditSchema, value).map(textEdit);
}
