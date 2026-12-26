/*
 * No exports. Protect how a mentioned path resolves against the project's files: exact and case-insensitive matches,
 * workspace-root-relative candidates, directories, suffixes only when exactly one candidate fits, and line:column
 * locations parsed apart from the path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCodexFileLinkHref, resolveProjectFileLinkTarget } from "./markdown-links";

const candidatePaths = ["src/a.ts", "src/b/c.ts", "lib/b/d.ts", "web:app/x.ts"];
const resolve = (value: string, paths: readonly string[] = candidatePaths) =>
  resolveProjectFileLinkTarget(value, { candidatePaths: paths });

test("an exact path resolves to its file, whatever its case, keeping its location", () => {
  const located = resolve("src/a.ts:12");
  assert.deepEqual([located?.openPath, located?.lineNumber], ["src/a.ts", 12]);
  assert.equal(resolve("SRC/A.ts")?.openPath, "src/a.ts");
  assert.equal(resolve("./src/a.ts")?.targetType, "file");
});

test("a line and column both stay out of the path", () => {
  const located = resolve("src/a.ts:12:3");
  assert.deepEqual([located?.openPath, located?.lineNumber, located?.columnNumber], ["src/a.ts", 12, 3]);
  assert.deepEqual(parseCodexFileLinkHref("C:/x/a.ts:12:3"), { absolutePath: "C:/x/a.ts", lineNumber: 12, columnNumber: 3 });
  assert.deepEqual(parseCodexFileLinkHref("C:/x/a.ts:12"), { absolutePath: "C:/x/a.ts", lineNumber: 12, columnNumber: null });
});

test("a path inside a workspace root resolves to that root's candidate", () => {
  assert.equal(resolve("app/x.ts")?.openPath, "web:app/x.ts");
  assert.equal(resolve("app")?.openPath, "web:app");
  assert.equal(resolve("app")?.targetType, "directory");
});

test("a directory resolves when no line is given", () => {
  const target = resolve("src/b");
  assert.deepEqual([target?.openPath, target?.targetType], ["src/b", "directory"]);
  assert.equal(resolve("src/b:4"), null);
});

test("a suffix resolves only when one candidate ends with it", () => {
  assert.equal(resolve("c.ts")?.openPath, "src/b/c.ts");
  assert.equal(resolve("b/c.ts")?.openPath, "src/b/c.ts");
  assert.equal(resolve("c.ts", [...candidatePaths, "other/c.ts"]), null);
  assert.equal(resolve("c.ts", candidatePaths.filter(path => path !== "src/b/c.ts")), null);
  assert.equal(resolveProjectFileLinkTarget("c.ts", { candidatePaths, allowSuffixMatch: false }), null);
});

test("a directory suffix resolves only when one directory ends with it", () => {
  assert.equal(resolve("b"), null);
  const target = resolve("src/b".slice(4), ["src/b/c.ts"]);
  assert.deepEqual([target?.openPath, target?.targetType], ["src/b", "directory"]);
});

test("a workspace-qualified mention knows whether it names a file or a directory", () => {
  const workspaceRoots = [{ id: "web", rootPath: "C:/project" }];
  assert.equal(resolveProjectFileLinkTarget("web:app", { candidatePaths, workspaceRoots })?.targetType, "directory");
  assert.equal(resolveProjectFileLinkTarget("web:app/x.ts", { candidatePaths, workspaceRoots })?.targetType, "file");
  assert.equal(resolveProjectFileLinkTarget("C:/project/app", { candidatePaths, workspaceRoots })?.targetType, "directory");
});
