/*
 * Exports:
 * - ClaimedTestSelection: selected test files, reload batches the claims dirty, and claimed files worth splitting.
 * - default ClaimedTestSelector: select companions from claims and current reload/import graphs.
 */
import { createRequire } from "node:module";
import path from "node:path";
import ProjectTestCatalog from "../../../../../test/ProjectTestCatalog";
import ProjectImportGraph from "../ProjectImportGraph";
import { findReloadSplitHints, type ReloadSplitHint } from "./reload-split-hints";
import TestReloadOwnership, { type ReloadBatch, type TestReloadNode } from "./TestReloadOwnership";

export interface ClaimedTestSelection {
  files: string[];
  reload: ReloadBatch[];
  splitHints: ReloadSplitHint[];
}

export default class ClaimedTestSelector {
  private readonly ownership: TestReloadOwnership;

  constructor(
    private readonly catalog: ProjectTestCatalog,
    private readonly graph: ProjectImportGraph,
    roots: readonly TestReloadNode[],
    modules: ReadonlyMap<string, string>,
  ) {
    this.ownership = new TestReloadOwnership(catalog.root, catalog.sources, graph, roots, modules);
  }

  static async load(catalog: ProjectTestCatalog) {
    // This is a local, short-lived command process. Loading definitions never constructs a host.
    const require = createRequire(path.join(catalog.root, "daemon", "package.json"));
    const server = require(path.join(catalog.root, "daemon/server/daemon-root-node.ts")) as { default: { roots: TestReloadNode[] } };
    const app = require(path.join(catalog.root, "app/server/runtime/app-root-node.ts")) as { default: { roots: TestReloadNode[] } };
    const modules = new Map<string, string>();
    for (const loaded of Object.values(require.cache)) {
      const exported = loaded?.exports?.default as Partial<TestReloadNode> | undefined;
      if (loaded && exported && typeof exported.scope === "string" && Array.isArray(exported.children)) {
        modules.set(exported.scope, loaded.filename);
      }
    }
    return new ClaimedTestSelector(catalog, new ProjectImportGraph(catalog.root, catalog.files), [...server.default.roots, ...app.default.roots], modules);
  }

  select(claims: readonly string[]): ClaimedTestSelection {
    this.catalog.validate();
    if (!claims.length) throw new Error("No live Workbench claims. Claim the intended files before running pnpm test.");
    const owning = new Set<string>();
    const claimedSources = new Set<string>();
    const selectedTests = new Set<string>();
    for (const claim of claims) {
      const absolute = path.resolve(this.catalog.root, claim);
      const relative = path.relative(this.catalog.root, absolute);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Claim escapes the Workbench repository: ${claim}`);
      }
      this.ownership.claimOwners(absolute).forEach(scope => owning.add(scope));
      for (const file of this.catalog.files.filter(file => file === absolute || file.startsWith(`${absolute}${path.sep}`))) {
        if (this.catalog.owners.has(file)) selectedTests.add(file);
        else claimedSources.add(file);
      }
    }
    const selectedSources = new Set(claimedSources);
    for (const scope of this.ownership.reloaded(owning)) {
      const module = this.ownership.module(scope);
      if (module) selectedSources.add(module);
    }
    // Reloading a consumer does not make its unchanged dependencies affected sources.
    const tests = new Set(this.catalog.tests);
    const affected = this.graph.closure(selectedSources, "importers", tests);
    this.catalog.companions(affected).forEach(file => selectedTests.add(file));
    for (const source of affected) {
      for (const importer of this.graph.importers.get(source) ?? []) {
        if (tests.has(importer)) selectedTests.add(importer);
      }
    }
    if (!selectedTests.size) throw new Error("No tests match the current Workbench claims.");
    return {
      files: [...selectedTests].sort(),
      reload: this.ownership.batches(owning),
      splitHints: findReloadSplitHints(this.ownership, this.graph, claimedSources, tests),
    };
  }
}
