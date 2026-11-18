/*
 * Exports:
 * - default WorkbenchCoreStatsFeature: build usage and claim statistics (rename history, tool prompt cost, the wb feedback
 *   project) and account limit tracking.
 */
import path from "node:path";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import { readWorkbenchInstructionSources } from "../lib/workbench/instructions/instruction-source";
import type { ReloadableNodeBuild } from "../runtime/ReloadableNode";
import WorkbenchClaimRenameController from "../stats/WorkbenchClaimRenameController";
import WorkbenchStatsController from "../stats/WorkbenchStatsController";
import WorkbenchToolCatalogueTokens from "../stats/WorkbenchToolCatalogueTokens";
import WorkbenchAccountLimitsController from "../providers/WorkbenchAccountLimitsController";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";

export default class WorkbenchCoreStatsFeature {
  readonly stats: WorkbenchStatsController;
  readonly accountLimits: WorkbenchAccountLimitsController;

  constructor(ports: {
    context: Pick<DaemonProcessContext, "legacyMigrationProjectRoot">;
    database: DaemonDatabaseRegistration;
    providers: WorkbenchProviderDispatcher;
    projectCatalog: WorkbenchProjectCatalogController;
    run: ReloadableNodeBuild<DaemonRuntimeObjects>["run"];
    log: ProcessLogPort;
  }) {
    const { projectCatalog, providers, run } = ports;
    const stats = this.stats = new WorkbenchStatsController({
      // Refreshes reuse the shared read, which records into these stats as it lands.
      readLimits: harness => this.accountLimits.fresh(harness),
      renames: new WorkbenchClaimRenameController({
        listRoots: async (projectId) => {
          const catalog = await projectCatalog.readCatalog();
          return catalog.data.filter((project) => projectId === null || project.id === projectId).flatMap((project) => (
            project.roots.map((root) => ({ projectId: project.id, rootId: root.id, workspaceRoot: root.rootPath }))
          ));
        },
      }),
      database: ports.database,
      log: ports.log,
      // wb feedback belongs to the project whose root is this daemon's own Workbench checkout.
      resolveWorkbenchProjectId: async () => {
        const key = (value: string) => {
          const resolved = path.resolve(value);
          return process.platform === "win32" ? resolved.toLowerCase() : resolved;
        };
        const workbenchRoot = key(ports.context.legacyMigrationProjectRoot);
        const catalog = await projectCatalog.readCatalog();
        return catalog.data.find((candidate) => candidate.roots.some((root) => key(root.rootPath) === workbenchRoot))?.id ?? null;
      },
      toolCatalogue: new WorkbenchToolCatalogueTokens({
        harnesses: installedProviderKeys,
        readToolSpecs: harness => run("mcp", mcp => mcp.listToolSpecs(harness), "Stats tool spec catalogue"),
        readInstructionTools: () => run("mcp", mcp => mcp.listInstructionTools(), "Stats instruction tool catalogue"),
        readInstructionSources: () => readWorkbenchInstructionSources(),
      }),
    });
    this.accountLimits = new WorkbenchAccountLimitsController({
      read: harness => {
        const key = installedProviderKeys.find(candidate => candidate === harness);
        return key ? providers.get(key).account?.limits.read() ?? null : null;
      },
      record: (harness, limits) => stats.observeAccountLimits(harness, limits),
      log: ports.log,
    });
  }
}
