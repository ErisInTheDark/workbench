/*
 * Exports:
 * - dxlintInitializeParams: what Workbench tells `dxlint lsp` it is and supports, for a project's roots.
 * - languageIdOf: the LSP language id a document opens with.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

/** `roots[0]` is the server's root and working folder. */
export function dxlintInitializeParams(roots: readonly string[]) {
  return {
    processId: process.pid,
    clientInfo: { name: "Workbench" },
    rootUri: pathToFileURL(roots[0]!).href,
    workspaceFolders: roots.map(folder => ({ uri: pathToFileURL(folder).href, name: path.basename(folder) })),
    // Projects are the user's own, as trusted as their project-scoped MCP servers, so `.dx` commands run.
    initializationOptions: { scanWorkspace: true, inspectHover: false, runCommands: true },
    capabilities: {
      window: { workDoneProgress: true, showDocument: { support: false } },
      workspace: {
        applyEdit: true,
        configuration: true,
        workspaceFolders: true,
        workspaceEdit: { documentChanges: true, resourceOperations: ["create", "rename"] },
        didChangeWatchedFiles: { dynamicRegistration: false },
        codeLens: { refreshSupport: true },
        inlayHint: { refreshSupport: true },
        semanticTokens: { refreshSupport: true },
      },
      textDocument: {
        synchronization: { didSave: true },
        publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] }, codeDescriptionSupport: true },
        hover: { contentFormat: ["markdown", "plaintext"] },
        completion: { completionItem: {
          snippetSupport: true, insertReplaceSupport: true, documentationFormat: ["markdown", "plaintext"],
        }, contextSupport: true },
        definition: { linkSupport: true },
        references: {},
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        codeAction: {
          codeActionLiteralSupport: { codeActionKind: { valueSet: ["", "quickfix", "refactor", "source", "source.fixAll", "source.organizeImports"] } },
          isPreferredSupport: true, disabledSupport: true, dataSupport: true, resolveSupport: { properties: ["edit"] },
        },
        formatting: {},
        codeLens: {},
        inlayHint: {},
        rename: { prepareSupport: true },
      },
    },
  };
}

const LANGUAGE_IDS: Readonly<Record<string, string>> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescriptreact", js: "javascript", mjs: "javascript", cjs: "javascript",
  jsx: "javascriptreact", rs: "rust", py: "python", md: "markdown", json: "json", jsonc: "jsonc", yml: "yaml", yaml: "yaml",
  cs: "csharp", go: "go", html: "html", css: "css", scss: "scss", dx: "dx", toml: "toml", sh: "shellscript", ps1: "powershell",
};

/** dxlint decides which files it owns from `.dx`; the id only names the language for hosted servers. */
export function languageIdOf(filePath: string) {
  if (path.basename(filePath) === ".dx") return "dx";
  const extension = path.extname(filePath).slice(1).toLowerCase();
  return LANGUAGE_IDS[extension] ?? (extension || "plaintext");
}
