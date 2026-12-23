/*
 * Exports:
 * - TestReloadNode: declared entries/assets and child boundaries of one reload node.
 * - ReloadBatch: one reload root scope and the dependant scopes its reload cascades to.
 * - default TestReloadOwnership: which reload nodes own each file, and how owning scopes cascade into reload batches.
 */
import path from "node:path";
import { createGitignoreMatcher } from "workbench-shared/source-pattern-matcher";
import type ProjectImportGraph from "../ProjectImportGraph";

export interface TestReloadNode {
  scope: string;
  entries?: readonly string[];
  assets?: string;
  children: readonly TestReloadNode[];
}

export interface ReloadBatch {
  scope: string;
  dependants: string[];
}

export default class TestReloadOwnership {
  private readonly nodes = new Map<string, TestReloadNode>();
  private readonly owned = new Map<string, ReadonlySet<string>>();
  private readonly matchers = new Map<string, ReturnType<typeof createGitignoreMatcher>>();

  constructor(
    private readonly root: string,
    sources: readonly string[],
    graph: ProjectImportGraph,
    roots: readonly TestReloadNode[],
    private readonly modules: ReadonlyMap<string, string>,
  ) {
    const visit = (node: TestReloadNode) => {
      if (this.nodes.has(node.scope)) return;
      this.nodes.set(node.scope, node);
      node.children.forEach(visit);
    };
    roots.forEach(visit);
    const nodeFiles = new Set(modules.values());
    for (const node of this.nodes.values()) {
      const matcher = createGitignoreMatcher(node.assets ?? "");
      this.matchers.set(node.scope, matcher);
      const files = sources.filter(file => matcher.matches(path.relative(root, file)));
      const module = modules.get(node.scope);
      if (module) files.push(module);
      files.push(...node.entries ?? []);
      const stops = new Set([...nodeFiles].filter(file => file !== module));
      this.owned.set(node.scope, graph.closure(files, "imports", stops));
    }
  }

  module(scope: string) {
    return this.modules.get(scope);
  }

  /** Scopes whose owned import closure contains `file`. */
  owners(file: string) {
    return [...this.owned].filter(([, files]) => files.has(file)).map(([scope]) => scope);
  }

  /** Scopes owning a claimed path: an asset match, or any owned file at or under it. */
  claimOwners(absolute: string) {
    const relative = path.relative(this.root, absolute) || ".";
    return [...this.nodes.keys()].filter(scope => this.matchers.get(scope)!.matchesPathOrDescendant(relative)
      || [...this.owned.get(scope)!].some(file => file === absolute || file.startsWith(`${absolute}${path.sep}`)));
  }

  /** The given scopes plus every scope their reload cascades to. */
  reloaded(scopes: Iterable<string>) {
    const found = new Set<string>();
    const add = (node: TestReloadNode) => {
      if (found.has(node.scope)) return;
      found.add(node.scope);
      node.children.forEach(add);
    };
    for (const scope of scopes) add(this.nodes.get(scope)!);
    return found;
  }

  /** Given scopes not already reloaded by another given scope, each with its cascade. */
  batches(scopes: Iterable<string>): ReloadBatch[] {
    const given = new Set(scopes);
    const dependantsOf = (scope: string) => [...this.reloaded([scope])].filter(dependant => dependant !== scope).sort();
    const covered = new Set([...given].flatMap(dependantsOf));
    return [...given].filter(scope => !covered.has(scope)).sort().map(scope => ({ scope, dependants: dependantsOf(scope) }));
  }
}
