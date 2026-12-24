/*
 * No production exports. Protects the LSP-to-Workbench edge: file URIs and project paths, completion placement, workspace
 * edits and dxlint's client commands.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";

import { createProjectPaths, toCommand, toCompletionList, toWorkspaceEdit } from "./lsp-conversion";

const ROOT = path.resolve("/work/app");
const OTHER = path.resolve("/work/lib");
const single = createProjectPaths({ id: ProjectIdSchema.parse("p"), kind: "git", root: ROOT, rootPath: ROOT,
  roots: [{ id: "app", name: "app", root: ROOT, rootPath: ROOT }] });
const workspace = createProjectPaths({ id: ProjectIdSchema.parse("w"), kind: "workspace", root: ROOT, rootPath: ROOT, roots: [
  { id: "app", name: "app", root: ROOT, rootPath: ROOT }, { id: "lib", name: "lib", root: OTHER, rootPath: OTHER },
] });
const uri = (...parts: string[]) => pathToFileURL(path.join(...parts)).href;
const at = (line: number, start: number, end: number) => ({ start: { line, character: start }, end: { line, character: end } });

test("file URIs map to project paths, root-qualified in workspaces, and files outside stay external", () => {
  assert.deepEqual(single.fromUri(uri(ROOT, "src", "a.ts")), { path: "src/a.ts", external: false });
  assert.deepEqual(workspace.fromUri(uri(OTHER, "b.ts")), { path: "lib:b.ts", external: false });
  assert.deepEqual(single.fromUri(uri(OTHER, "b.ts")), { path: path.join(OTHER, "b.ts"), external: true });
  assert.equal(single.fromUri("untitled:1"), null);
  assert.equal(single.toUri("src/a.ts"), uri(ROOT, "src", "a.ts"));
});

test("completions without a range replace the word being typed, and snippet items say so", () => {
  const list = toCompletionList(single, { isIncomplete: true, items: [
    { label: "length", insertText: "length" },
    { label: "log", textEdit: { newText: "log($1)", insert: at(0, 6, 7), replace: at(0, 6, 9) }, insertTextFormat: 2, kind: 3 },
    { nope: true },
  ] }, "items.len", { line: 0, character: 9 });
  assert.equal(list.incomplete, true);
  assert.deepEqual(list.items.map(item => [item.label, item.kind, item.edit]), [
    ["length", null, { range: at(0, 6, 9), text: "length", snippet: false }],
    ["log", "function", { range: at(0, 6, 7), text: "log($1)", snippet: true }],
  ]);
});

test("workspace edits gather edits per file, keep renames inside the project, and count what they cannot carry", () => {
  const converted = toWorkspaceEdit(single, {
    changes: { [uri(ROOT, "a.ts")]: [{ range: at(0, 0, 1), newText: "x" }] },
    documentChanges: [
      { textDocument: { uri: uri(ROOT, "a.ts"), version: 1 }, edits: [{ range: at(1, 0, 0), snippet: { value: "${1:y}" } }] },
      { kind: "rename", oldUri: uri(ROOT, "a.ts"), newUri: uri(ROOT, "b.ts") },
      { kind: "rename", oldUri: uri(ROOT, "a.ts"), newUri: uri(OTHER, "b.ts") },
      { kind: "delete", uri: uri(ROOT, "c.ts") },
    ],
  });
  assert.deepEqual(converted, {
    edit: {
      files: [{ path: "a.ts", external: false, edits: [
        { range: at(0, 0, 1), text: "x", snippet: false }, { range: at(1, 0, 0), text: "${1:y}", snippet: true },
      ] }],
      renames: [{ from: "a.ts", to: "b.ts" }],
    },
    skipped: 2,
  });
});

test("dxlint's client commands become editor actions and others run on the server", () => {
  assert.deepEqual(toCommand(single, { title: "", command: "dxlint.renamePlaceholder", arguments: [uri(ROOT, "a.ts"), { line: 2, character: 4 }] }),
    { kind: "rename", path: "a.ts", position: { line: 2, character: 4 } });
  assert.deepEqual(toCommand(single, { title: "Fix", command: "eslint.apply", arguments: [1] }),
    { kind: "server", title: "Fix", command: "eslint.apply", arguments: [1] });
});
