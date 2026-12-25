/*
 * Exports:
 * - DxlintServerLaunch/DxlintServerResolution: how to start a project's `dxlint lsp`, or why it has none.
 * - resolveDxlintServer: find the project's dxlint, its library and the copy to run.
 * - DxlintLanguageSessionOptions: the project, its documents, how to find and watch the server, and where changes go.
 * - default DxlintLanguageSession: own one project folder's `dxlint lsp`: start and restart it (a new build, library or
 *   `dxlint/outdated`), sync the documents observed through it, answer what the server asks, keep diagnostics, forward file
 *   changes, and answer every language feature in Workbench types.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type {
  LanguageDiagnostic, LanguageDocumentFact, LanguageFeatureRequest, LanguageFeatureResponse, LanguageSessionStatus, TextEdit,
} from "workbench-shared/workbench/language/project-language";
import { mergeSemanticTokens, translateSemanticTokens } from "workbench-shared/workbench/language/semantic-tokens";
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import watchOffLoop from "../lib/off-loop-watch";
import { copyDxlintBuild, dxlintCandidates, findDxlintBuild, findDxlintLibrary, type DxlintBuild } from "./dxlint-binary";
import LspConnection, { LspResponseError, type LspConnectionOptions } from "./LspConnection";
import { dxlintInitializeParams, languageIdOf } from "./lsp-client";
import {
  toAutoInsert, toCodeAction, toCodeActions, toCodeLenses, toCompletionList, toDiagnostics, toHover, toInlayHints, toLocations,
  toPrepareRename, toSearch, toServerCommand, toServerCommands, toSymbols, toTextEdits, toWorkspaceEdit, type ProjectPaths,
} from "./lsp-conversion";
import type WorkbenchProjectDocumentController from "./WorkbenchProjectDocumentController";
import type { LanguageDocumentChange, LanguageDocumentText } from "./WorkbenchProjectDocumentController";

export interface DxlintServerLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The build to watch for replacement; null when the launch names no package build. */
  build: DxlintBuild | null;
  /** The library to watch: the server reads it once, so changes need a new server. */
  library: string | null;
}

export type DxlintServerResolution =
  | { kind: "found"; launch: DxlintServerLaunch }
  /** `watch`: files whose appearance may make it found. */
  | { kind: "missing"; message: string; watch: string[] };

export async function resolveDxlintServer(roots: readonly string[], copiesDirectory: string): Promise<DxlintServerResolution> {
  const candidates = dxlintCandidates(roots);
  const build = await findDxlintBuild(candidates);
  if (!build) {
    return { kind: "missing", message: "This project has no @inthedark/dxlint (npm install --save-dev @inthedark/dxlint).", watch: candidates };
  }
  const library = await findDxlintLibrary(build.path);
  return { kind: "found", launch: {
    command: await copyDxlintBuild(build, copiesDirectory),
    // No `--stdio`: `dxlint lsp` rejects it and talks over stdio anyway.
    args: ["lsp"],
    env: { ...process.env, DXLINT_LIBRARY: library },
    build, library,
  } };
}

type Connection = Pick<LspConnection, "request" | "notify" | "shutdown" | "closed">;
type Documents = Pick<WorkbenchProjectDocumentController, "observe" | "diskChanged" | "applyWorkspaceEdit">;

export interface DxlintLanguageSessionOptions {
  projectId: string;
  paths: ProjectPaths;
  documents: Documents;
  resolveServer(): Promise<DxlintServerResolution>;
  /** Defaults to spawning an `LspConnection`. */
  connect?(options: LspConnectionOptions): Connection;
  /** Calls `changed` with each name changed under `target`, relative to it; null when unnamed. Returns a closer. */
  watchTree?(target: string, changed: (name: string | null) => void): () => void;
  /** Polls one file for replacement. Returns a closer. */
  watchFile?: (file: string, changed: () => void) => () => void;
  /** Status, diagnostics or the refresh revision changed. */
  onChange(): void;
  log: ProcessLogPort;
  settleMs?: number;
  shutdownMs?: number;
}

/** Longer than a build poll, so one install or rebuild is one restart. */
const RESTART_SETTLE_MS = 1_500;
const BUILD_POLL_MS = 1_000;
const SHUTDOWN_MS = 5_000;
const KEPT_CODE_ACTIONS = 500;
/** VS Code's default watcher excludes; changes to dxlint's own package arrive through the library watch. */
const SKIPPED_FOLDERS = ["node_modules", ".git"];
const FILE_CHANGED = 2;
const FILE_DELETED = 3;

const defaultWatchTree = (target: string, changed: (name: string | null) => void) => {
  const watch = watchOffLoop(target, { recursive: true }, changed, () => changed(null));
  return () => watch.close();
};
const defaultWatchFile = (file: string, changed: () => void) => {
  const listener = (current: fs.Stats, previous: fs.Stats) => {
    if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) changed();
  };
  fs.watchFile(file, { interval: BUILD_POLL_MS }, listener);
  return () => fs.unwatchFile(file, listener);
};

interface Opened {
  handle: ReturnType<Documents["observe"]>;
  observers: number;
  /** The version the server has; null until opened there. */
  sent: number | null;
}

const LegendSchema = z.object({ tokenTypes: z.array(z.string()), tokenModifiers: z.array(z.string()) });
const TokenDataSchema = z.object({ data: z.array(z.number().int().nonnegative()) });
const HostedTokensSchema = TokenDataSchema.extend({ legend: LegendSchema });
const InitializeResultSchema = z.object({
  capabilities: z.object({
    codeActionProvider: z.union([z.boolean(), z.object({ resolveProvider: z.boolean().optional() })]).optional(),
    experimental: z.object({ highlights: z.object({ tokenTypes: z.array(z.string()) }).optional() }).optional(),
  }).optional(),
});

function read<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> | null {
  const conformed = conformToZodSchema(schema, value);
  return conformed.success ? conformed.data : null;
}

const comparable = (file: string) => process.platform === "win32" || process.platform === "darwin" ? file.toLowerCase() : file;

export default class DxlintLanguageSession {
  #status: LanguageSessionStatus = { phase: "stopped", message: null };
  #connection: Connection | null = null;
  /** Bumps on every start and stop; work from an older one is dropped. */
  #generation = 0;
  #scopes: string[] = [];
  #resolvesCodeActions = false;
  #refreshRevision = 0;
  readonly #opened = new Map<string, Opened>();
  /** By comparable absolute path: converted for observers, raw for the code action context. */
  readonly #diagnostics = new Map<string, { converted: LanguageDiagnostic[]; raw: unknown[] }>();
  readonly #codeActions = new Map<string, unknown>();
  #focused: string | null = null;
  #closers: (() => void)[] = [];
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #build: DxlintBuild | null = null;
  #disposed = false;

  constructor(private readonly options: DxlintLanguageSessionOptions) {}

  get status() { return this.#status; }

  /** Starts the server unless running or starting. */
  start() {
    if (this.#disposed || this.#status.phase === "starting" || this.#status.phase === "running") return;
    // A failed or missing server's watches belong to the attempt being replaced.
    for (const close of this.#closers.splice(0)) close();
    void this.#start(++this.#generation);
  }

  async restart() {
    await this.#stop();
    this.start();
  }

  async restartServers() {
    await this.#connection?.request("dxlint/restartServers", null);
  }

  async dispose() {
    this.#disposed = true;
    await this.#stop();
    for (const opened of this.#opened.values()) opened.handle.release();
    this.#opened.clear();
  }

  /** The document is shown: the session opens it on the server and keeps it in sync until the last release. */
  observe(filePath: string) {
    let opened = this.#opened.get(filePath);
    if (!opened) {
      const handle = this.options.documents.observe(this.options.projectId, filePath, change => this.#documentChanged(filePath, change));
      opened = { handle, observers: 0, sent: null };
      this.#opened.set(filePath, opened);
      this.#sync(filePath);
      this.#sendFocus();
    }
    opened.observers += 1;
    const owned = opened;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      owned.observers -= 1;
      if (owned.observers || this.#opened.get(filePath) !== owned) return;
      this.#opened.delete(filePath);
      owned.handle.release();
      if (owned.sent !== null) this.#connection?.notify("textDocument/didClose", { textDocument: { uri: this.options.paths.toUri(filePath) } });
      if (this.#focused === filePath) this.#focused = null;
      this.#sendFocus();
    };
  }

  fact(filePath: string): LanguageDocumentFact {
    const document = this.#opened.get(filePath)?.handle.read();
    return {
      status: this.#status,
      version: this.#opened.get(filePath)?.sent ?? null,
      draft: document?.draft ?? false,
      diagnostics: this.#diagnostics.get(comparable(this.options.paths.absolute(filePath)))?.converted ?? [],
      refreshRevision: this.#refreshRevision,
    };
  }

  async request(filePath: string, request: LanguageFeatureRequest, signal?: AbortSignal): Promise<LanguageFeatureResponse> {
    const opened = this.#opened.get(filePath);
    const document = opened?.handle.read();
    const connection = this.#connection;
    if (!opened || !document || opened.sent === null) throw new Error("The document is not open in its language session yet.");
    if (!connection || this.#status.phase !== "running") throw new Error(this.#status.message ?? "The language session is not running.");
    const version = opened.sent;
    const textDocument = { uri: this.options.paths.toUri(filePath) };
    const ask = (method: string, params: object) => connection.request(method, { textDocument, ...params }, signal);
    const paths = this.options.paths;
    const answer = <Response extends LanguageFeatureResponse>(response: Omit<Response, "version">) => ({ ...response, version }) as Response;
    switch (request.feature) {
      case "highlights": return answer({ feature: "highlights", result: await this.#highlights(ask) });
      case "hover": return answer({ feature: "hover", result: toHover(await ask("textDocument/hover", { position: request.position })) });
      case "completion": return answer({ feature: "completion", result: toCompletionList(paths, await ask("textDocument/completion", {
        position: request.position,
        context: request.trigger ? { triggerKind: 2, triggerCharacter: request.trigger } : { triggerKind: 1 },
      }), document.text, request.position) });
      case "definition": return answer({ feature: "definition",
        result: toLocations(paths, await ask("textDocument/definition", { position: request.position })) });
      case "references": return answer({ feature: "references", result: toLocations(paths, await ask("textDocument/references", {
        position: request.position, context: { includeDeclaration: request.includeDeclaration },
      })) });
      case "documentSymbols": return answer({ feature: "documentSymbols", result: toSymbols(await ask("textDocument/documentSymbol", {})) });
      case "codeActions": return answer({ feature: "codeActions", result: await this.#codeActionsFor(ask, filePath, request.range, request.only) });
      case "resolveCodeAction": {
        const raw = this.#codeActions.get(request.resolveId);
        const resolved = raw === undefined ? null : await connection.request("codeAction/resolve", raw, signal);
        return answer({ feature: "resolveCodeAction",
          result: resolved === null ? null : toCodeAction(paths, resolved, false, () => request.resolveId) });
      }
      case "formatting": return answer({ feature: "formatting", result: toTextEdits(await ask("textDocument/formatting", {
        options: { tabSize: request.tabSize, insertSpaces: request.insertSpaces },
      })) });
      case "codeLenses": return answer({ feature: "codeLenses", result: toCodeLenses(paths, await ask("textDocument/codeLens", {})) });
      case "inlayHints": return answer({ feature: "inlayHints", result: toInlayHints(await ask("textDocument/inlayHint", { range: request.range })) });
      case "prepareRename": return answer({ feature: "prepareRename",
        result: toPrepareRename(await ask("textDocument/prepareRename", { position: request.position }), document.text, request.position) });
      case "rename": {
        const edit = toWorkspaceEdit(paths, await ask("textDocument/rename", { position: request.position, newName: request.newName }));
        return answer({ feature: "rename", result: edit?.edit ?? null });
      }
      case "autoInsert": {
        const found = await connection.request("textDocument/_vs_onAutoInsert", {
          _vs_textDocument: textDocument, _vs_position: request.position, _vs_ch: request.character,
        }, signal);
        return answer({ feature: "autoInsert", result: toAutoInsert(found) });
      }
      case "search": return answer({ feature: "search",
        result: toSearch(paths, await connection.request("dxlint/search", { query: request.query, limit: request.limit }, signal)) });
      case "serverCommands": return answer({ feature: "serverCommands", result: toServerCommands(await ask("dxlint/commands", {})) });
      case "runServerCommand": {
        const action = request.command.action;
        if (action.kind === "sourceAction") {
          const end = { line: Number.MAX_SAFE_INTEGER, character: 0 };
          return answer({ feature: "runServerCommand", result: { kind: "codeActions",
            actions: await this.#codeActionsFor(ask, filePath, { start: { line: 0, character: 0 }, end }, [action.codeActionKind]) } });
        }
        return answer({ feature: "runServerCommand", result: { kind: "locations",
          locations: toLocations(paths, await ask(action.method, { position: request.position })) } });
      }
      case "executeCommand": {
        if (request.command.kind === "server") await connection.request("workspace/executeCommand", toServerCommand(request.command), signal);
        return answer({ feature: "executeCommand", result: null });
      }
      case "focus": {
        this.#focused = filePath;
        this.#sendFocus();
        return answer({ feature: "focus", result: null });
      }
    }
  }

  async #highlights(ask: (method: string, params: object) => Promise<unknown>) {
    if (!this.#scopes.length) return { scopes: [], data: [] };
    const scopes = this.#scopes;
    const [ours, theirs] = await Promise.all([
      ask("dxlint/semanticTokens", {}).then(value => read(TokenDataSchema, value)?.data ?? []),
      ask("dxlint/hostedTokens", {}).then(value => read(HostedTokensSchema, value), () => null),
    ]);
    return { scopes, data: mergeSemanticTokens(ours, theirs ? translateSemanticTokens(theirs.data, theirs.legend, scopes) : []) };
  }

  async #codeActionsFor(ask: (method: string, params: object) => Promise<unknown>, filePath: string,
    range: { start: { line: number; character: number }; end: { line: number; character: number } }, only: string[] | null) {
    const raw = this.#diagnostics.get(comparable(this.options.paths.absolute(filePath)))?.raw ?? [];
    const overlapping = raw.filter(diagnostic => {
      const at = read(z.object({ range: z.object({
        start: z.object({ line: z.number(), character: z.number() }), end: z.object({ line: z.number(), character: z.number() }),
      }) }), diagnostic)?.range;
      return at && !(at.end.line < range.start.line || (at.end.line === range.start.line && at.end.character < range.start.character)
        || at.start.line > range.end.line || (at.start.line === range.end.line && at.start.character > range.end.character));
    });
    const found = await ask("textDocument/codeAction", { range, context: { diagnostics: overlapping, ...(only ? { only } : {}) } });
    return toCodeActions(this.options.paths, found, this.#resolvesCodeActions, rawAction => {
      const id = randomUUID();
      this.#codeActions.set(id, rawAction);
      for (const old of this.#codeActions.keys()) {
        if (this.#codeActions.size <= KEPT_CODE_ACTIONS) break;
        this.#codeActions.delete(old);
      }
      return id;
    });
  }

  async #start(generation: number) {
    const current = () => generation === this.#generation && !this.#disposed;
    this.#setStatus({ phase: "starting", message: null });
    let resolution: DxlintServerResolution;
    try {
      resolution = await this.options.resolveServer();
    } catch (error) {
      if (current()) this.#fail(error);
      return;
    }
    if (!current()) return;
    if (resolution.kind === "missing") {
      this.#setStatus({ phase: "missing", message: resolution.message });
      const watch = this.options.watchFile ?? defaultWatchFile;
      this.#closers.push(...resolution.watch.map(file => watch(file, () => this.#scheduleRestart(generation))));
      return;
    }
    const { launch } = resolution;
    this.#build = launch.build;
    this.#watchReplacement(generation, launch);
    const root = this.options.paths.roots[0]!;
    let connection: Connection;
    try {
      connection = (this.options.connect ?? (options => new LspConnection(options)))({
        command: launch.command, args: launch.args, cwd: root, env: launch.env,
        onRequest: (method, params) => this.#serverRequest(generation, method, params),
        onNotification: (method, params) => { if (current()) this.#serverNotification(generation, method, params); },
        onStderr: text => this.options.log({ source: "PROJECT", subject: `dxlint ${this.options.projectId} stderr`, status: "warning",
          detail: text.trim().slice(0, 500) }),
        onClose: error => { if (current()) this.#closed(error); },
      });
    } catch (error) {
      this.#fail(error);
      return;
    }
    this.#connection = connection;
    try {
      const result = read(InitializeResultSchema, await connection.request("initialize", dxlintInitializeParams(this.options.paths.roots)));
      if (!current()) return;
      const capabilities = result?.capabilities;
      this.#scopes = capabilities?.experimental?.highlights?.tokenTypes ?? [];
      this.#resolvesCodeActions = typeof capabilities?.codeActionProvider === "object" && capabilities.codeActionProvider.resolveProvider === true;
      connection.notify("initialized", {});
    } catch (error) {
      if (current()) { this.#fail(error); void connection.shutdown(this.options.shutdownMs ?? SHUTDOWN_MS); }
      return;
    }
    this.#watchProject(generation);
    this.#setStatus({ phase: "running", message: null });
    for (const filePath of this.#opened.keys()) this.#sync(filePath);
    this.#sendFocus();
  }

  async #serverRequest(generation: number, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      // Hosted servers' settings belong to the project's `.dx`, not to an editor: every section reads as unset.
      case "dxlint/settings": {
        const sections = read(z.object({ sections: z.array(z.string()) }), params)?.sections ?? [];
        return sections.map(() => ({ defaults: {}, explicit: {} }));
      }
      case "workspace/configuration": return (read(z.object({ items: z.array(z.unknown()) }), params)?.items ?? []).map(() => null);
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
      case "window/showMessageRequest": return null;
      case "workspace/codeLens/refresh":
      case "workspace/inlayHint/refresh":
      case "workspace/semanticTokens/refresh":
        if (generation === this.#generation) this.#refresh();
        return null;
      case "workspace/applyEdit": {
        const converted = toWorkspaceEdit(this.options.paths, read(z.object({ edit: z.unknown() }), params)?.edit);
        if (!converted) return { applied: false, failureReason: "The edit could not be read." };
        const failed = await this.options.documents.applyWorkspaceEdit(this.options.projectId, converted.edit);
        return failed.length || converted.skipped
          ? { applied: false, failureReason: `Not applied: ${failed.join(", ") || `${converted.skipped} unsupported changes`}.` }
          : { applied: true };
      }
      default: throw LspResponseError.methodNotFound(method);
    }
  }

  #serverNotification(generation: number, method: string, params: unknown) {
    switch (method) {
      case "textDocument/publishDiagnostics": {
        const published = read(z.object({ uri: z.string(), diagnostics: z.array(z.unknown()) }), params);
        const file = published ? this.options.paths.fromUri(published.uri) : null;
        if (!published || !file) return;
        const key = comparable(file.external ? file.path : this.options.paths.absolute(file.path));
        if (published.diagnostics.length) {
          this.#diagnostics.set(key, { converted: toDiagnostics(this.options.paths, published.diagnostics), raw: published.diagnostics });
        } else {
          this.#diagnostics.delete(key);
        }
        this.options.onChange();
        return;
      }
      case "dxlint/configChanged":
      case "dxlint/serversChanged": this.#refresh(); return;
      // A newer dxlint owns the cache: a different build restarts, otherwise the server shows the error.
      case "dxlint/outdated": void this.#restartIfReplaced(generation); return;
      case "window/logMessage":
      case "window/showMessage": {
        const message = read(z.object({ type: z.number().int(), message: z.string() }), params);
        if (message && message.type <= 2) {
          this.options.log({ source: "PROJECT", subject: `dxlint ${this.options.projectId}`, status: message.type === 1 ? "error" : "warning",
            detail: message.message.slice(0, 500) });
        }
        return;
      }
      default: return;
    }
  }

  #refresh() {
    this.#refreshRevision += 1;
    this.options.onChange();
  }

  async #restartIfReplaced(generation: number) {
    const build = this.#build;
    const now = build ? await findDxlintBuild([build.path]) : null;
    if (generation === this.#generation && build && now?.key !== build.key) this.#scheduleRestart(generation);
  }

  #watchReplacement(generation: number, launch: DxlintServerLaunch) {
    if (launch.build) this.#closers.push((this.options.watchFile ?? defaultWatchFile)(launch.build.path, () => this.#scheduleRestart(generation)));
    const library = launch.library;
    if (library) {
      this.#closers.push((this.options.watchTree ?? defaultWatchTree)(library, name => {
        const top = name?.replaceAll("\\", "/").split("/")[0];
        if (name === null || top === "std" || top === "rules") this.#scheduleRestart(generation);
      }));
    }
  }

  /** Changed files reach the server as one notification per watcher turn; a checkout touching thousands is one message. */
  #watchProject(generation: number) {
    const changed = new Set<string>();
    const flush = async () => {
      const files = [...changed];
      changed.clear();
      const changes = await Promise.all(files.map(async file => ({
        uri: pathUri(file), type: await fs.promises.stat(file).then(() => FILE_CHANGED, () => FILE_DELETED),
      })));
      if (generation === this.#generation) this.#connection?.notify("workspace/didChangeWatchedFiles", { changes });
    };
    for (const root of this.options.paths.roots) {
      this.#closers.push((this.options.watchTree ?? defaultWatchTree)(root, name => {
        if (generation !== this.#generation || name === null) return;
        const relative = name.replaceAll("\\", "/");
        if (SKIPPED_FOLDERS.some(folder => relative === folder || relative.startsWith(`${folder}/`))) return;
        const absolute = path.join(root, relative);
        const file = this.options.paths.fromUri(pathUri(absolute));
        if (file && !file.external) this.options.documents.diskChanged(this.options.projectId, file.path);
        if (!changed.size) queueMicrotask(() => void flush());
        changed.add(absolute);
      }));
    }
  }

  #scheduleRestart(generation: number) {
    if (generation !== this.#generation || this.#disposed) return;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (generation === this.#generation) void this.restart();
    }, this.options.settleMs ?? RESTART_SETTLE_MS);
  }

  #documentChanged(filePath: string, change: LanguageDocumentChange) {
    const opened = this.#opened.get(filePath);
    if (!opened || !this.#connection || this.#status.phase !== "running") return;
    if (opened.sent === null) { this.#sync(filePath); return; }
    this.#sendChange(filePath, opened, change.document, change.changes);
  }

  /** Opens the document on the running server once its text is known. */
  #sync(filePath: string) {
    const opened = this.#opened.get(filePath);
    const document = opened?.handle.read();
    if (!opened || !document || opened.sent !== null || !this.#connection || this.#status.phase !== "running") return;
    this.#connection.notify("textDocument/didOpen", { textDocument: {
      uri: this.options.paths.toUri(filePath), languageId: languageIdOf(filePath), version: document.version, text: document.text,
    } });
    opened.sent = document.version;
    this.options.onChange();
  }

  #sendChange(filePath: string, opened: Opened, document: LanguageDocumentText, changes: TextEdit[] | null) {
    if (document.version === opened.sent) return;
    this.#connection?.notify("textDocument/didChange", {
      textDocument: { uri: this.options.paths.toUri(filePath), version: document.version },
      contentChanges: changes ? changes.map(edit => ({ range: edit.range, text: edit.text })) : [{ text: document.text }],
    });
    opened.sent = document.version;
    this.options.onChange();
  }

  #sendFocus() {
    if (this.#status.phase !== "running") return;
    const tabs = [...this.#opened.keys()].map(filePath => this.options.paths.toUri(filePath));
    const visible = this.#focused && this.#opened.has(this.#focused) ? [this.options.paths.toUri(this.#focused)] : [];
    this.#connection?.notify("dxlint/focus", { visible, tabs });
  }

  #closed(error: Error | null) {
    this.#connection = null;
    this.#resetServerState();
    this.#setStatus(error ? { phase: "failed", message: error.message } : { phase: "stopped", message: null });
  }

  #fail(error: unknown) {
    this.options.log({ source: "PROJECT", subject: `dxlint ${this.options.projectId} start`, status: "failed", error });
    this.#setStatus({ phase: "failed", message: error instanceof Error ? error.message : "dxlint could not start." });
  }

  #resetServerState() {
    for (const opened of this.#opened.values()) opened.sent = null;
    this.#diagnostics.clear();
    this.#codeActions.clear();
  }

  async #stop() {
    this.#generation += 1;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    for (const close of this.#closers.splice(0)) close();
    const connection = this.#connection;
    this.#connection = null;
    this.#resetServerState();
    this.#setStatus({ phase: "stopped", message: null });
    if (connection && !connection.closed) await connection.shutdown(this.options.shutdownMs ?? SHUTDOWN_MS);
  }

  #setStatus(status: LanguageSessionStatus) {
    this.#status = status;
    this.options.onChange();
  }
}

const pathUri = (file: string) => pathToFileURL(file).href;
