/*
 * Exports:
 * - ProjectSelectionPorts: the facts one selection derives from, and the workspace it reports selection demand to.
 * - default ProjectSelectionController: own the one project selection that the rows query, the app's selection demand
 *   and every sidebar reader share; re-derive it on refresh and notify only when it changes.
 */
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import type { WorkspaceProjectReference, WorkspaceQuery } from "workbench-shared/workbench/workspace/workspace-observation";
import type { WorkspaceQueryHandle } from "../app/WorkbenchWorkspaceClient";
import { resolveProjectSelection, type ProjectSelection, type ProjectSelectionFacts } from "./project-selection";

type SelectionQuery = Extract<WorkspaceQuery, { kind: "projectSelection" }>;

export interface ProjectSelectionPorts {
  facts(): ProjectSelectionFacts;
  /** The attached daemon, which owns folder-sidebar selections; null until known. */
  attachedDaemonId(): string | null;
  observe(query: SelectionQuery): WorkspaceQueryHandle<"projectSelection">;
}

export default class ProjectSelectionController {
  private snapshot: ProjectSelection;
  private readonly listeners = new Set<() => void>();
  private demand: WorkspaceQueryHandle<"projectSelection"> | null = null;
  private disposed = false;

  constructor(private readonly ports: ProjectSelectionPorts) {
    this.snapshot = resolveProjectSelection(ports.facts());
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Re-derives from the current facts; listeners hear only a changed selection, and demand follows it. */
  refresh() {
    if (this.disposed) return;
    const next = resolveProjectSelection(this.ports.facts());
    const query = this.demandQuery(next);
    if (!this.demand) this.demand = this.ports.observe(query);
    else this.demand.retarget(query);
    if (areDeeplyEqual(this.snapshot, next)) return;
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }

  dispose() {
    this.disposed = true;
    this.demand?.release();
    this.demand = null;
    this.listeners.clear();
  }

  private demandQuery(selection: ProjectSelection): SelectionQuery {
    const daemonId = this.ports.attachedDaemonId();
    const logical = selection.displayedLogicalProjects !== undefined;
    const projects = selection.selectionProjectIds.flatMap<WorkspaceProjectReference>(id => logical
      ? [{ kind: "logical", projectId: LogicalProjectIdSchema.parse(id) }]
      : daemonId ? [{ kind: "location", location: { daemonId: DaemonIdSchema.parse(daemonId), projectId: ProjectIdSchema.parse(id) } }] : []);
    return { kind: "projectSelection", projects };
  }
}
