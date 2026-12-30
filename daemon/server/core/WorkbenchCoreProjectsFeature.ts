/*
 * Exports:
 * - default WorkbenchCoreProjectsFeature: build the core generation's settings, project catalogue, snapshots, search, project store and project files.
 */
import { ProjectIdSchema, ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonDatabaseRegistration } from "../daemon-runtime-objects";
import type { WorkbenchProjectStartup } from "../database/project/workbench-project-persistence";
import { comparablePath } from "../lib/comparable-path";
import { readRegisteredGitWorktrees } from "../lib/git";
import WorkbenchServerSettings from "../lib/workbench/settings/WorkbenchServerSettings";
import { readDeviceIdentity } from "../store/device-identity";
import WorkbenchProjectStore from "../store/WorkbenchProjectStore";
import WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import WorkbenchProjectFileController from "../project/WorkbenchProjectFileController";
import WorkbenchProjectSnapshotController from "../project/WorkbenchProjectSnapshotController";
import WorkbenchSearchController from "../project/WorkbenchSearchController";

export default class WorkbenchCoreProjectsFeature {
  readonly settings: WorkbenchServerSettings;
  readonly catalog: WorkbenchProjectCatalogController;
  readonly snapshot: WorkbenchProjectSnapshotController;
  readonly search: WorkbenchSearchController;
  readonly store: WorkbenchProjectStore;
  readonly files: WorkbenchProjectFileController;

  constructor({ context, database, initialCatalog }: {
    context: DaemonProcessContext;
    database: DaemonDatabaseRegistration;
    initialCatalog?: WorkbenchProjectStartup;
  }) {
    this.settings = new WorkbenchServerSettings(database);
    const catalog = this.catalog = new WorkbenchProjectCatalogController({
      initialProjects: initialCatalog,
      // The daemon's own checkout always has a project, so wb feedback and Workbench threads have an owner.
      pinnedProjectRoots: [context.legacyMigrationProjectRoot],
      persistence: database,
      merging: database,
      settings: this.settings,
      resolveThreadProjectId: async (threadReference) => (
        await database.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadReference) })
      )?.projectId ?? null,
    });
    const snapshot = this.snapshot = new WorkbenchProjectSnapshotController({
      observeProject: (projectId) => { void catalog.observeProjectIcon(ProjectIdSchema.parse(projectId)); },
      resolveProjectById: (projectId) => catalog.resolveProjectById(projectId),
    });
    this.search = new WorkbenchSearchController({
      database,
      readCatalog: () => catalog.readCatalog(),
      readProjectSnapshot: (projectId) => snapshot.readProjectSnapshot(projectId),
    });
    this.store = new WorkbenchProjectStore({
      execute: command => database.executeProjectStore(command),
      readDeviceIdentity,
      resolveProjectById: projectId => catalog.resolveProjectById(projectId),
      resolveProjectFromCwd: cwd => catalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Project store" }),
      resolveMainCheckout: async (project) => {
        if (project.kind !== "git") return null;
        // Git lists a repository's main worktree first, a submodule's included.
        const [main] = await readRegisteredGitWorktrees(project.root).catch(() => []);
        if (!main || comparablePath(main) === comparablePath(project.root)) return null;
        const found = catalog.getCurrentSnapshot().data.find(candidate => comparablePath(candidate.rootPath) === comparablePath(main));
        return found ? await catalog.resolveProjectById(found.id) : null;
      },
    });
    this.files = new WorkbenchProjectFileController(catalog, snapshot);
  }
}
