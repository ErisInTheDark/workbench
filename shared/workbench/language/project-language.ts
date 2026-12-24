/*
 * Exports:
 * - TextPositionSchema/TextRangeSchema/TextEditSchema (+types): zero-based line and UTF-16 character positions, ranges and edits.
 * - LanguageSessionStatusSchema/LanguageSessionStatus: whether a folder's language session runs, and why not.
 * - LanguageDiagnosticSchema/LanguageDiagnostic: one problem the session reports for a document, with its observation key.
 * - LanguageLocationSchema/LanguageLocation: a range in a project file, or in a file outside the project (`external`, absolute path).
 * - HighlightTokensSchema/HighlightTokens: semantic token data (LSP encoding) over TextMate-scope names.
 * - LanguageCommandSchema/LanguageCommand: what a code action, lens or completion asks the editor or server to do.
 * - LanguageWorkspaceEditSchema/LanguageWorkspaceEdit: edits across files and file renames.
 * - Hover, completion, symbol, code action, code lens, inlay hint, rename, auto insert, search and server command schemas (+types).
 * - LanguageFeatureRequestSchema/LanguageFeatureRequest: one feature asked of a document's session.
 * - LanguageFeatureResponseSchema/LanguageFeatureResponse/LanguageFeatureResult: its typed answer, with the document version answered.
 * - LanguageDocumentOpenResultSchema/LanguageDocumentEditResultSchema (+types): shared draft upload and edit outcomes.
 * - LanguageDocumentFactSchema/LanguageDocumentFact: the observed language facts of one document.
 */
import { z } from "workbench-shared/schema";

const line = z.number().int().nonnegative();

export const TextPositionSchema = z.object({ line, character: line }).strict();
export type TextPosition = z.infer<typeof TextPositionSchema>;

export const TextRangeSchema = z.object({ start: TextPositionSchema, end: TextPositionSchema }).strict();
export type TextRange = z.infer<typeof TextRangeSchema>;

export const TextEditSchema = z.object({ range: TextRangeSchema, text: z.string() }).strict();
export type TextEdit = z.infer<typeof TextEditSchema>;

export const LanguageSessionStatusSchema = z.object({
  phase: z.enum(["starting", "running", "missing", "failed", "stopped"]),
  message: z.string().nullable(),
}).strict();
export type LanguageSessionStatus = z.infer<typeof LanguageSessionStatusSchema>;

export const LanguageLocationSchema = z.object({
  /** Project-relative with `/`, or absolute when `external`. */
  path: z.string().min(1),
  external: z.boolean(),
  range: TextRangeSchema,
}).strict();
export type LanguageLocation = z.infer<typeof LanguageLocationSchema>;

export const LanguageDiagnosticSchema = z.object({
  /** Stable while the diagnostic is unchanged, so observations ship only the ones a relint changed. */
  key: z.string().min(1),
  range: TextRangeSchema,
  severity: z.enum(["error", "warning", "information", "hint"]),
  message: z.string(),
  code: z.string().nullable(),
  codeHref: z.string().nullable(),
  source: z.string().nullable(),
  tags: z.array(z.enum(["unnecessary", "deprecated"])),
  related: z.array(z.object({ location: LanguageLocationSchema, message: z.string() }).strict()),
}).strict();
export type LanguageDiagnostic = z.infer<typeof LanguageDiagnosticSchema>;

export const HighlightTokensSchema = z.object({
  /** Token type names: TextMate scopes with `-` for `.` (`keyword-control-flow`). */
  scopes: z.array(z.string()),
  data: z.array(z.number().int().nonnegative()),
}).strict();
export type HighlightTokens = z.infer<typeof HighlightTokensSchema>;

export const SnippetEditSchema = TextEditSchema.extend({ snippet: z.boolean() }).strict();
export type SnippetEdit = z.infer<typeof SnippetEditSchema>;

export const LanguageCommandSchema = z.discriminatedUnion("kind", [
  /** Start renaming the name at `position`, so the language's own rename updates every use. */
  z.object({ kind: z.literal("rename"), path: z.string().min(1), position: TextPositionSchema }).strict(),
  z.object({
    kind: z.literal("showLocations"), path: z.string().min(1), position: TextPositionSchema,
    locations: z.array(LanguageLocationSchema),
  }).strict(),
  /** Runs on the server (`workspace/executeCommand`). */
  z.object({ kind: z.literal("server"), title: z.string(), command: z.string().min(1), arguments: z.array(z.json()) }).strict(),
]);
export type LanguageCommand = z.infer<typeof LanguageCommandSchema>;

export const LanguageWorkspaceEditSchema = z.object({
  files: z.array(z.object({ path: z.string().min(1), external: z.boolean(), edits: z.array(SnippetEditSchema) }).strict()),
  renames: z.array(z.object({ from: z.string().min(1), to: z.string().min(1) }).strict()),
}).strict();
export type LanguageWorkspaceEdit = z.infer<typeof LanguageWorkspaceEditSchema>;

export const LanguageHoverSchema = z.object({ markdown: z.string(), range: TextRangeSchema.nullable() }).strict();
export type LanguageHover = z.infer<typeof LanguageHoverSchema>;

export const COMPLETION_KINDS = [
  "text", "method", "function", "constructor", "field", "variable", "class", "interface", "module", "property", "unit", "value",
  "enum", "keyword", "snippet", "color", "file", "reference", "folder", "enumMember", "constant", "struct", "event", "operator",
  "typeParameter",
] as const;
export const LanguageCompletionItemSchema = z.object({
  label: z.string(),
  kind: z.enum(COMPLETION_KINDS).nullable(),
  detail: z.string().nullable(),
  documentation: z.string().nullable(),
  edit: SnippetEditSchema,
  additionalEdits: z.array(TextEditSchema),
  sortText: z.string().nullable(),
  filterText: z.string().nullable(),
  preselect: z.boolean(),
  command: LanguageCommandSchema.nullable(),
}).strict();
export type LanguageCompletionItem = z.infer<typeof LanguageCompletionItemSchema>;
export const LanguageCompletionListSchema = z.object({ incomplete: z.boolean(), items: z.array(LanguageCompletionItemSchema) }).strict();
export type LanguageCompletionList = z.infer<typeof LanguageCompletionListSchema>;

export const SYMBOL_KINDS = [
  "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum", "interface", "function",
  "variable", "constant", "string", "number", "boolean", "array", "object", "key", "null", "enumMember", "struct", "event",
  "operator", "typeParameter",
] as const;
export interface LanguageSymbol {
  name: string;
  detail: string | null;
  kind: typeof SYMBOL_KINDS[number];
  range: TextRange;
  selectionRange: TextRange;
  children: LanguageSymbol[];
}
export const LanguageSymbolSchema: z.ZodType<LanguageSymbol> = z.lazy(() => z.object({
  name: z.string(),
  detail: z.string().nullable(),
  kind: z.enum(SYMBOL_KINDS),
  range: TextRangeSchema,
  selectionRange: TextRangeSchema,
  children: z.array(LanguageSymbolSchema),
}).strict());

export const LanguageCodeActionSchema = z.object({
  title: z.string(),
  kind: z.string().nullable(),
  preferred: z.boolean(),
  /** Diagnostic keys this action fixes. */
  fixes: z.array(z.string()),
  edit: LanguageWorkspaceEditSchema.nullable(),
  command: LanguageCommandSchema.nullable(),
  /** Set while the edit still needs resolving (`resolveCodeAction`). */
  resolveId: z.string().nullable(),
  disabled: z.string().nullable(),
}).strict();
export type LanguageCodeAction = z.infer<typeof LanguageCodeActionSchema>;

export const LanguageCodeLensSchema = z.object({ range: TextRangeSchema, command: LanguageCommandSchema.nullable() }).strict();
export type LanguageCodeLens = z.infer<typeof LanguageCodeLensSchema>;

export const LanguageInlayHintSchema = z.object({
  position: TextPositionSchema,
  label: z.string(),
  kind: z.enum(["type", "parameter"]).nullable(),
  paddingLeft: z.boolean(),
  paddingRight: z.boolean(),
  tooltip: z.string().nullable(),
}).strict();
export type LanguageInlayHint = z.infer<typeof LanguageInlayHintSchema>;

export const LanguagePrepareRenameSchema = z.object({ range: TextRangeSchema, placeholder: z.string() }).strict();
export type LanguagePrepareRename = z.infer<typeof LanguagePrepareRenameSchema>;

export const LanguageSearchSchema = z.object({
  items: z.array(z.object({
    location: LanguageLocationSchema,
    icon: z.string().nullable(),
    label: z.string(),
    description: z.string().nullable(),
    detail: z.string().nullable(),
  }).strict()),
  errors: z.array(z.string()),
  notes: z.array(z.string()),
  /** The searches to start from; `default` is the one an empty box opens on. */
  prefixes: z.array(z.object({ prefix: z.string(), title: z.string(), default: z.boolean() }).strict()),
}).strict();
export type LanguageSearch = z.infer<typeof LanguageSearchSchema>;

/** A `.dx`-declared command of the servers serving a document. */
export const LanguageServerCommandSchema = z.object({
  title: z.string(),
  action: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("sourceAction"), codeActionKind: z.string().min(1) }).strict(),
    z.object({ kind: z.literal("locations"), method: z.string().min(1) }).strict(),
  ]),
}).strict();
export type LanguageServerCommand = z.infer<typeof LanguageServerCommandSchema>;

const at = { position: TextPositionSchema };
export const LanguageFeatureRequestSchema = z.discriminatedUnion("feature", [
  z.object({ feature: z.literal("highlights") }).strict(),
  z.object({ feature: z.literal("hover"), ...at }).strict(),
  z.object({ feature: z.literal("completion"), ...at, trigger: z.string().nullable() }).strict(),
  z.object({ feature: z.literal("definition"), ...at }).strict(),
  z.object({ feature: z.literal("references"), ...at, includeDeclaration: z.boolean() }).strict(),
  z.object({ feature: z.literal("documentSymbols") }).strict(),
  z.object({ feature: z.literal("codeActions"), range: TextRangeSchema, only: z.array(z.string()).nullable() }).strict(),
  z.object({ feature: z.literal("resolveCodeAction"), resolveId: z.string().min(1) }).strict(),
  z.object({ feature: z.literal("formatting"), tabSize: z.number().int().positive(), insertSpaces: z.boolean() }).strict(),
  z.object({ feature: z.literal("codeLenses") }).strict(),
  z.object({ feature: z.literal("inlayHints"), range: TextRangeSchema }).strict(),
  z.object({ feature: z.literal("prepareRename"), ...at }).strict(),
  z.object({ feature: z.literal("rename"), ...at, newName: z.string().min(1) }).strict(),
  z.object({ feature: z.literal("autoInsert"), ...at, character: z.string().length(1) }).strict(),
  z.object({ feature: z.literal("search"), query: z.string(), limit: z.number().int().nonnegative() }).strict(),
  z.object({ feature: z.literal("serverCommands") }).strict(),
  z.object({ feature: z.literal("runServerCommand"), ...at, command: LanguageServerCommandSchema }).strict(),
  z.object({ feature: z.literal("executeCommand"), command: LanguageCommandSchema }).strict(),
  /** The editor shows this document now: the session lints it before the rest. */
  z.object({ feature: z.literal("focus") }).strict(),
]);
export type LanguageFeatureRequest = z.infer<typeof LanguageFeatureRequestSchema>;
export type LanguageFeature = LanguageFeatureRequest["feature"];

const locations = z.array(LanguageLocationSchema);
const resultSchemas = {
  highlights: HighlightTokensSchema,
  hover: LanguageHoverSchema.nullable(),
  completion: LanguageCompletionListSchema,
  definition: locations,
  references: locations,
  documentSymbols: z.array(LanguageSymbolSchema),
  codeActions: z.array(LanguageCodeActionSchema),
  resolveCodeAction: LanguageCodeActionSchema.nullable(),
  formatting: z.array(TextEditSchema),
  codeLenses: z.array(LanguageCodeLensSchema),
  inlayHints: z.array(LanguageInlayHintSchema),
  prepareRename: LanguagePrepareRenameSchema.nullable(),
  rename: LanguageWorkspaceEditSchema.nullable(),
  autoInsert: SnippetEditSchema.nullable(),
  search: LanguageSearchSchema,
  serverCommands: z.array(LanguageServerCommandSchema),
  runServerCommand: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("locations"), locations }).strict(),
    z.object({ kind: z.literal("codeActions"), actions: z.array(LanguageCodeActionSchema) }).strict(),
  ]),
  executeCommand: z.null(),
  focus: z.null(),
} satisfies Record<LanguageFeature, z.ZodType>;
export type LanguageFeatureResult<Feature extends LanguageFeature> = z.infer<typeof resultSchemas[Feature]>;

const response = <Feature extends LanguageFeature>(feature: Feature) => z.object({
  feature: z.literal(feature),
  /** The document version the answer was computed for. */
  version: z.number().int().nonnegative(),
  result: resultSchemas[feature],
}).strict();
export const LanguageFeatureResponseSchema = z.discriminatedUnion("feature", [
  response("highlights"), response("hover"), response("completion"), response("definition"), response("references"),
  response("documentSymbols"), response("codeActions"), response("resolveCodeAction"), response("formatting"),
  response("codeLenses"), response("inlayHints"), response("prepareRename"), response("rename"), response("autoInsert"),
  response("search"), response("serverCommands"), response("runServerCommand"), response("executeCommand"), response("focus"),
]);
export type LanguageFeatureResponse<Feature extends LanguageFeature = LanguageFeature> = Extract<
  z.infer<typeof LanguageFeatureResponseSchema>, { feature: Feature }
>;

const documentText = { version: z.number().int().nonnegative(), text: z.string(), baseMtimeMs: z.number().nullable() };
/** The shared draft after an upload: the existing one when another upload came first. */
export const LanguageDocumentOpenResultSchema = z.object({ ...documentText, created: z.boolean() }).strict();
export type LanguageDocumentOpenResult = z.infer<typeof LanguageDocumentOpenResultSchema>;

export const LanguageDocumentEditResultSchema = z.discriminatedUnion("accepted", [
  z.object({ accepted: z.literal(true), version: documentText.version }).strict(),
  /** The edit was made against an older version; the current draft wins. */
  z.object({ accepted: z.literal(false), ...documentText }).strict(),
]);
export type LanguageDocumentEditResult = z.infer<typeof LanguageDocumentEditResultSchema>;

export const LanguageDocumentFactSchema = z.object({
  status: LanguageSessionStatusSchema,
  /** The version the session holds; null until it opened the document. */
  version: z.number().int().nonnegative().nullable(),
  /** Whether the document is a shared draft rather than the file on disk. */
  draft: z.boolean(),
  diagnostics: z.array(LanguageDiagnosticSchema),
  /**
   * Bumps whenever pulled features (highlights, code lenses, inlay hints) may have changed without an edit: a config reload,
   * a hosted server starting, a server's refresh request.
   */
  refreshRevision: z.number().int().nonnegative(),
}).strict();
export type LanguageDocumentFact = z.infer<typeof LanguageDocumentFactSchema>;
