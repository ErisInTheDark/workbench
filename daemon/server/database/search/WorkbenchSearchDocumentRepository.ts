/*
 * Exports:
 * - default WorkbenchSearchDocumentRepository: writes workspace search's SQLite document projections: seeded actions and setting
 *   definitions, projects, project files, and project rekeying.
 */
import type Database from "better-sqlite3";
import WorkbenchProjectRepository from "../project/WorkbenchProjectRepository.ts";
import { WORKBENCH_SEARCH_ACTIONS } from "workbench-shared/workbench/search/workbench-search";
import { WORKBENCH_SETTING_DEFINITIONS } from "workbench-shared/workbench/settings/workbench-setting-definitions";

export default class WorkbenchSearchDocumentRepository {
  /** Seeds the shared action and setting registries on construction, so every writer serves the current definitions. */
  constructor(private readonly database: Database.Database) {
    this.seedStaticDocuments();
  }

  rekeyProject(previousId: string, projectId: string) {
    this.database.prepare(`
      UPDATE workbench_search_documents SET
        document_key = CASE kind WHEN 'project' THEN 'project:' || ? WHEN 'file' THEN 'file:' || ? || ':' || target ELSE document_key END,
        target = CASE kind WHEN 'project' THEN ? ELSE target END,
        detail = CASE kind WHEN 'file' THEN ? ELSE detail END,
        search_text = CASE kind WHEN 'project' THEN title || ' ' || ? || ' ' || detail ELSE search_text END,
        project_id = ?
      WHERE project_id = ?
    `).run(projectId, projectId, projectId, projectId, projectId, projectId, previousId);
  }

  replaceProjects(projects: readonly { id: string; name: string; rootPath: string }[]) {
    const replace = this.database.transaction(() => {
      this.database.prepare("DELETE FROM workbench_search_documents WHERE kind = 'project'").run();
      const insert = this.database.prepare(`
        INSERT INTO workbench_search_documents
          (document_key, kind, project_id, title, detail, target, search_text, updated_at)
        VALUES (?, 'project', ?, ?, ?, ?, ?, ?)
      `);
      const now = Date.now();
      for (const project of projects) {
        const id = new WorkbenchProjectRepository(this.database).admitStoredReference(project.id);
        insert.run(`project:${id}`, id, project.name, project.rootPath, id, `${project.name} ${id} ${project.rootPath}`, now);
      }
    });
    replace();
  }

  replaceProjectFiles(projectId: string, paths: readonly string[]) {
    const replace = this.database.transaction(() => {
      projectId = new WorkbenchProjectRepository(this.database).admitStoredReference(projectId);
      this.database.prepare("DELETE FROM workbench_search_documents WHERE kind = 'file' AND project_id = ?").run(projectId);
      const insert = this.database.prepare(`
        INSERT INTO workbench_search_documents
          (document_key, kind, project_id, title, detail, target, search_text, updated_at)
        VALUES (?, 'file', ?, ?, ?, ?, ?, ?)
      `);
      const now = Date.now();
      for (const path of paths) {
        insert.run(`file:${projectId}:${path}`, projectId, path, projectId, path, path, now);
      }
    });
    replace();
  }

  private seedStaticDocuments() {
    const insert = this.database.prepare(`
      INSERT INTO workbench_search_documents
        (document_key, kind, project_id, title, detail, target, search_text, updated_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, 0)
      ON CONFLICT(document_key) DO UPDATE SET
        title = excluded.title, detail = excluded.detail, target = excluded.target,
        search_text = excluded.search_text
    `);
    const seed = this.database.transaction(() => {
      for (const action of WORKBENCH_SEARCH_ACTIONS) {
        insert.run(`action:${action.id}`, "action", action.title, action.shortcut, action.id, `${action.title} ${action.shortcut}`);
      }
      for (const definition of Object.values(WORKBENCH_SETTING_DEFINITIONS)) {
        const detail = definition.description ?? "";
        insert.run(
          `setting:${definition.key}`,
          "projectSetting",
          definition.label,
          detail,
          definition.key,
          `${definition.label} ${detail}`.trimEnd(),
        );
      }
    });
    seed();
  }
}
