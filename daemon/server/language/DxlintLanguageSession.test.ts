/*
 * No production exports. Protects a language session against a scripted server: what it starts with, document sync,
 * diagnostics, merged highlights, resolvable code actions, restarting for a replaced build, and shutdown.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import { decodeSemanticTokens } from "workbench-shared/workbench/language/semantic-tokens";

import DxlintLanguageSession from "./DxlintLanguageSession";
import { findDxlintBuild } from "./dxlint-binary";
import LspConnection, { type LspConnectionOptions } from "./LspConnection";
import { createProjectPaths } from "./lsp-conversion";
import WorkbenchProjectDocumentController, { createLanguageDocumentDisk } from "./WorkbenchProjectDocumentController";

const SERVER = path.join(import.meta.dirname, "fake-language-server.test.fixtures.mjs");

type State = {
  initialize: { initializationOptions: unknown; workspaceFolders: { uri: string }[] };
  opened: { uri: string; languageId: string; version: number; text: string }[];
  changes: { textDocument: { version: number }; contentChanges: unknown[] }[];
};

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wb-language-")));
  await fs.writeFile(path.join(root, "a.ts"), "foo bar");
  const build = path.join(root, "build.bin");
  await fs.writeFile(build, "one");
  const project = { id: ProjectIdSchema.parse("p"), kind: "git" as const, root, rootPath: root,
    roots: [{ id: "root", name: "root", root, rootPath: root }] };
  const documents = new WorkbenchProjectDocumentController(createLanguageDocumentDisk(async () => project), (_subject, error) => { throw error; });
  const connections: LspConnection[] = [];
  const changes = new Set<() => void>();
  const session = new DxlintLanguageSession({
    projectId: "p", paths: createProjectPaths(project), documents, log: () => {},
    resolveServer: async () => ({ kind: "found", launch: {
      command: process.execPath, args: [SERVER], env: process.env, build: await findDxlintBuild([build]), library: null,
    } }),
    connect: (options: LspConnectionOptions) => { const connection = new LspConnection(options); connections.push(connection); return connection; },
    watchTree: () => () => {},
    watchFile: () => () => {},
    onChange: () => { for (const listener of [...changes]) listener(); },
    settleMs: 0,
  });
  t.after(async () => {
    await session.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  /** Resolves once `check` holds after some change. */
  const until = (check: () => boolean) => new Promise<void>(resolve => {
    if (check()) { resolve(); return; }
    const listener = () => { if (check()) { changes.delete(listener); resolve(); } };
    changes.add(listener);
  });
  const state = async () => await connections.at(-1)!.request("test/state", null) as State;
  return { root, build, session, documents, connections, until, state };
}

test("a session opens its documents with their text and reports what the server finds", async t => {
  const { root, session, until, state } = await fixture(t);
  session.observe("a.ts");
  session.start();
  await until(() => session.fact("a.ts").diagnostics.length > 0);

  const seen = await state();
  assert.deepEqual(seen.initialize.initializationOptions, { scanWorkspace: true, inspectHover: false, runCommands: true });
  assert.deepEqual(seen.initialize.workspaceFolders.map(folder => folder.uri), [pathToFileURL(root).href]);
  assert.deepEqual(seen.opened, [{ uri: pathToFileURL(path.join(root, "a.ts")).href, languageId: "typescript", version: 1, text: "foo bar" }]);
  const fact = session.fact("a.ts");
  assert.equal(fact.status.phase, "running");
  assert.equal(fact.version, 1);
  assert.deepEqual(fact.diagnostics.map(diagnostic => [diagnostic.severity, diagnostic.code, diagnostic.message]), [["warning", "no-foo", "version 1"]]);

  const highlights = await session.request("a.ts", { feature: "highlights" });
  assert.equal(highlights.feature, "highlights");
  if (highlights.feature !== "highlights") return;
  // The hosted server names `bar`, and wins over dxlint's own token there.
  assert.deepEqual(decodeSemanticTokens(highlights.result.data).map(token => [token.character, highlights.result.scopes[token.type]]),
    [[0, "keyword"], [4, "variable-other"]]);
});

test("draft edits reach the server as incremental changes, and code actions resolve into edits", async t => {
  const { session, documents, until, state } = await fixture(t);
  session.observe("a.ts");
  session.start();
  await until(() => session.fact("a.ts").version === 1);

  documents.open("p", "a.ts", "foo baz", null);
  documents.edit("p", "a.ts", 2, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, text: "qux" }]);
  await until(() => session.fact("a.ts").diagnostics[0]?.message === "version 3");
  const changes = (await state()).changes;
  assert.deepEqual(changes.map(change => change.textDocument.version), [2, 3]);
  assert.deepEqual(changes[0]!.contentChanges, [{ text: "foo baz" }]);
  assert.deepEqual(changes[1]!.contentChanges, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, text: "qux" }]);

  const actions = await session.request("a.ts", { feature: "codeActions", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, only: null });
  if (actions.feature !== "codeActions") throw new Error("wrong feature");
  const [action] = actions.result;
  assert.deepEqual(action?.fixes, session.fact("a.ts").diagnostics.map(diagnostic => diagnostic.key));
  assert.ok(action?.resolveId);
  const resolved = await session.request("a.ts", { feature: "resolveCodeAction", resolveId: action.resolveId });
  if (resolved.feature !== "resolveCodeAction") throw new Error("wrong feature");
  assert.deepEqual(resolved.result?.edit?.files.map(file => [file.path, file.edits.map(edit => edit.text)]), [["a.ts", ["bar"]]]);
});

test("a replaced build restarts the session when the server says it is outdated", async t => {
  const { build, session, connections, until } = await fixture(t);
  session.observe("a.ts");
  session.start();
  await until(() => session.fact("a.ts").version === 1);

  await fs.writeFile(build, "two, longer");
  await connections[0]!.request("test/outdated", null);
  await until(() => connections.length === 2 && session.fact("a.ts").version === 1 && session.status.phase === "running");
  assert.equal(connections[0]!.closed, true);
});
