/*
 * Exports:
 * - ReloadSplitHint: a file whose minority exports pull most of its reload scopes, and what splitting them out would leave.
 * - findReloadSplitHints: find files whose reload scopes would mostly drop away if a few exports moved to their own file.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type ProjectImportGraph from "../ProjectImportGraph";
import type TestReloadOwnership from "./TestReloadOwnership";

/** Splitting must spare at least this share of the file's reload scopes. */
const SPLIT_MIN_SAVING_SHARE = 0.5;
/** The costly exports, and the importers needing only them, must be at most this share of their totals. */
const SPLIT_MAX_MINORITY_SHARE = 0.25;
const RESOLUTION: ts.CompilerOptions = {
  allowJs: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true,
};

export interface ReloadSplitHint {
  file: string;
  scopes: number;
  exports: string[];
  usedExports: number;
  remaining: number;
}

/** Named runtime exports an importer uses, or every export when its usage cannot be narrowed. */
type ExportUse = ReadonlySet<string> | "all";

export function findReloadSplitHints(
  ownership: TestReloadOwnership,
  graph: ProjectImportGraph,
  files: Iterable<string>,
  ignoredImporters: ReadonlySet<string>,
): ReloadSplitHint[] {
  return [...files].flatMap(file => {
    const hint = splitHint(ownership, graph, file, ignoredImporters);
    return hint ? [hint] : [];
  });
}

function splitHint(ownership: TestReloadOwnership, graph: ProjectImportGraph, file: string, ignored: ReadonlySet<string>) {
  const owners = ownership.owners(file);
  if (!owners.length) return null;
  const total = ownership.reloaded(owners).size;
  const baseline = new Set<string>();
  const explained = new Set<string>();
  const exportScopes = new Map<string, Set<string>>();
  const exportImporters = new Map<string, Set<string>>();
  for (const importer of graph.importers.get(file) ?? []) {
    if (ignored.has(importer)) continue;
    const scopes = ownership.owners(importer);
    scopes.forEach(scope => explained.add(scope));
    const use = exportUse(importer, file);
    if (use === "all") {
      scopes.forEach(scope => baseline.add(scope));
      continue;
    }
    for (const name of use) {
      addAll(exportScopes, name, scopes);
      addAll(exportImporters, name, [importer]);
    }
  }
  owners.filter(scope => !explained.has(scope)).forEach(scope => baseline.add(scope));
  const groups = new Map<string, string[]>();
  for (const [name, scopes] of exportScopes) {
    const key = [...ownership.reloaded([...scopes, ...baseline])].sort().join("\n");
    groups.set(key, [...groups.get(key) ?? [], name]);
  }
  if (groups.size < 2) return null;
  const rest = (names: readonly string[]) => [...exportScopes].filter(([name]) => !names.includes(name));
  const remainingWithout = (names: readonly string[]) => ownership.reloaded([...baseline, ...rest(names).flatMap(([, scopes]) => [...scopes])]).size;
  const costly = [...groups.values()]
    .map(names => ({ names, remaining: remainingWithout(names) }))
    .reduce((best, group) => group.remaining < best.remaining ? group : best);
  if (total - costly.remaining < Math.max(1, total * SPLIT_MIN_SAVING_SHARE)) return null;
  const importersOf = (names: readonly string[]) => new Set(names.flatMap(name => [...exportImporters.get(name) ?? []]));
  const costlyImporters = importersOf(costly.names);
  const otherImporters = importersOf(rest(costly.names).map(([name]) => name));
  const exclusive = [...costlyImporters].filter(importer => !otherImporters.has(importer)).length;
  const importers = new Set([...costlyImporters, ...otherImporters]).size;
  if (costly.names.length > exportScopes.size * SPLIT_MAX_MINORITY_SHARE || exclusive > importers * SPLIT_MAX_MINORITY_SHARE) return null;
  return { file, scopes: total, exports: [...costly.names].sort(), usedExports: exportScopes.size, remaining: costly.remaining };
}

function addAll(map: Map<string, Set<string>>, key: string, values: Iterable<string>) {
  const set = map.get(key) ?? new Set<string>();
  for (const value of values) set.add(value);
  map.set(key, set);
}

function exportUse(importer: string, target: string): ExportUse {
  const source = ts.createSourceFile(importer, fs.readFileSync(importer, "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  let found = false;
  let all = false;
  const resolves = (specifier: string) => {
    let resolved = ts.resolveModuleName(specifier, importer, RESOLUTION, ts.sys).resolvedModule?.resolvedFileName;
    if (!resolved && specifier.startsWith(".")) resolved = path.resolve(path.dirname(importer), specifier);
    return !!resolved && fs.existsSync(resolved) && fs.realpathSync(resolved) === target;
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && resolves(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (!clause) all = true;
      if (clause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
        if (clause?.name) names.add("default");
        if (bindings && ts.isNamespaceImport(bindings)) all = true;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) if (!element.isTypeOnly) names.add((element.propertyName ?? element.name).text);
        }
      }
      found ||= clause?.phaseModifier !== ts.SyntaxKind.TypeKeyword;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
      && resolves(node.moduleSpecifier.text)) {
      found = true;
      const clause = node.exportClause;
      if (!clause || !ts.isNamedExports(clause)) all = true;
      else for (const element of clause.elements) if (!element.isTypeOnly) names.add((element.propertyName ?? element.name).text);
    } else if (ts.isImportEqualsDeclaration(node) || (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require")))) {
      const argument = ts.isCallExpression(node) ? node.arguments[0]
        : ts.isExternalModuleReference(node.moduleReference) ? node.moduleReference.expression : undefined;
      if (argument && ts.isStringLiteralLike(argument) && resolves(argument.text)) {
        found = true;
        all = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return !found || all ? "all" : names;
}
