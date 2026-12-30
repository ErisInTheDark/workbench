/*
 * Exports:
 * - WorkbenchProjectStorePorts: database, project resolution (including a linked worktree's main checkout) and machine
 *   identity collaborators.
 * - default WorkbenchProjectStore: own encrypted project store reads and writes for settings and the human CLI; cwd reads
 *   fall back to projects sharing the cwd's root, then a linked worktree's main checkout, whose keys reads also report.
 */
import os from "node:os";
import type { ProjectStoreSnapshot, ProjectStoreUpdateRequest } from "workbench-shared/workbench/project/project-store";
import type { ProjectStoreCommand, ProjectStoreResult } from "../database/store/WorkbenchProjectStoreRepository";
import type { ResolvedProject } from "../lib/project";
import { deriveProjectStoreKey, openProjectStoreValue, sealProjectStoreValue } from "./project-store-crypto";

export interface WorkbenchProjectStorePorts {
  execute(command: ProjectStoreCommand): Promise<ProjectStoreResult>;
  readDeviceIdentity(): Promise<string>;
  resolveProjectById(projectId: string): Promise<ResolvedProject>;
  resolveProjectFromCwd(cwd: string): Promise<{ project: ResolvedProject; sharedRootProjectIds?: readonly string[] }>;
  /** The catalogued main checkout of the repository `project` is a linked worktree of; null for a main checkout itself. */
  resolveMainCheckout(project: ResolvedProject): Promise<ResolvedProject | null>;
  now?: () => number;
  user?: () => string;
}

export default class WorkbenchProjectStore {
  #deviceIdentity: Promise<string> | null = null;

  constructor(private readonly ports: WorkbenchProjectStorePorts) {}

  async read(projectId: string): Promise<ProjectStoreSnapshot> {
    const project = await this.ports.resolveProjectById(projectId);
    const own = await this.#list(project.id);
    const secret = await this.#secret(project);
    const entries = own.map(entry => {
      const value = openProjectStoreValue(secret, project.id, entry.key, entry);
      return value === null ? { key: entry.key, unreadable: true as const } : { key: entry.key, value };
    });
    const main = await this.ports.resolveMainCheckout(project);
    return main ? { entries, inherited: { rootPath: main.rootPath, keys: (await this.#list(main.id)).map(entry => entry.key) } } : { entries };
  }

  async update({ projectId, removals, upserts }: ProjectStoreUpdateRequest) {
    const project = await this.ports.resolveProjectById(projectId);
    const secret = await this.#secret(project);
    await this.ports.execute({
      kind: "apply", projectId: project.id, removals, now: (this.ports.now ?? Date.now)(),
      upserts: upserts.map(({ key, value }) => ({ key, ...sealProjectStoreValue(secret, project.id, key, value) })),
    });
    return { ok: true as const };
  }

  /**
   * Reads the cwd's project, then projects sharing its root (a workspace including the checkout), then the main checkout
   * of a linked worktree, returning the first value or every project checked. Throws when a stored value cannot be
   * decrypted here.
   */
  async getFromCwd(cwd: string, key: string): Promise<{ value: string } | { value: null; projectIds: string[] }> {
    const { project, sharedRootProjectIds = [] } = await this.ports.resolveProjectFromCwd(cwd);
    const projectIds: string[] = [];
    for await (const candidate of this.#readOrder(project, sharedRootProjectIds)) {
      projectIds.push(candidate.id);
      const result = await this.ports.execute({ kind: "get", projectId: candidate.id, key });
      if (result.kind !== "entry") throw new Error("Unexpected project store get result.");
      if (!result.entry) continue;
      const value = openProjectStoreValue(await this.#secret(candidate), candidate.id, key, result.entry);
      if (value === null) throw new Error(`Store key ${key} cannot be decrypted for project ${candidate.id}, user and device. Set it again.`);
      return { value };
    }
    return { value: null, projectIds };
  }

  /** Writes to the cwd's own project and returns its id. */
  async setFromCwd(cwd: string, key: string, value: string) {
    const { project } = await this.ports.resolveProjectFromCwd(cwd);
    await this.update({ projectId: project.id, upserts: [{ key, value }], removals: [] });
    return project.id;
  }

  /** Resolves each fallback only once the ones before it lack the key. */
  async *#readOrder(project: ResolvedProject, sharedRootProjectIds: readonly string[]) {
    yield project;
    for (const projectId of sharedRootProjectIds) yield await this.ports.resolveProjectById(projectId);
    const main = await this.ports.resolveMainCheckout(project);
    if (main && main.id !== project.id && !sharedRootProjectIds.includes(main.id)) yield main;
  }

  async #list(projectId: string) {
    const result = await this.ports.execute({ kind: "list", projectId });
    if (result.kind !== "entries") throw new Error("Unexpected project store list result.");
    return result.entries;
  }

  async #secret(project: ResolvedProject) {
    this.#deviceIdentity ??= this.ports.readDeviceIdentity().catch(error => {
      this.#deviceIdentity = null;
      throw error;
    });
    return deriveProjectStoreKey({
      deviceId: await this.#deviceIdentity,
      projectLocation: `${project.kind}:${project.rootPath}`,
      user: (this.ports.user ?? (() => os.userInfo().username))(),
    });
  }
}
