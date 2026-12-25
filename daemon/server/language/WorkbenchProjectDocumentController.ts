/*
 * Exports:
 * - LanguageDocumentText: one document's current text, version and whether it is a shared draft.
 * - LanguageDocumentChange: what changed in an observed document: its new text, and the edits that made it when known.
 * - LanguageDocumentDisk: reading, writing and renaming project files; the default reads the project's disk.
 * - createLanguageDocumentDisk: the disk port over resolved projects.
 * - default WorkbenchProjectDocumentController: own the text every language session sees: the file on disk, or the one shared
 *   draft per document (the first upload wins; edits apply only at its current version), and workspace edits across files.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type {
  LanguageDocumentEditResult, LanguageDocumentOpenResult, LanguageWorkspaceEdit, TextEdit,
} from "workbench-shared/workbench/language/project-language";
import { applyTextEdits } from "workbench-shared/workbench/language/text-edits";
import { resolveProjectFilePath, type ResolvedProject } from "../lib/project";

export interface LanguageDocumentText {
  text: string;
  version: number;
  draft: boolean;
  baseMtimeMs: number | null;
}

export interface LanguageDocumentChange {
  document: LanguageDocumentText;
  /** Applied in order, as LSP's incremental changes; null when the whole text changed. */
  changes: TextEdit[] | null;
}

export interface LanguageDocumentDisk {
  /** Null when the file does not exist. */
  read: (projectId: string, filePath: string) => Promise<{ text: string; mtimeMs: number } | null>;
  /** `expectedMtimeMs` null: the file must not exist yet. Returns null on a conflict. */
  write(projectId: string, filePath: string, text: string, expectedMtimeMs: number | null): Promise<{ mtimeMs: number } | null>;
  rename(projectId: string, from: string, to: string): Promise<void>;
}

export function createLanguageDocumentDisk(resolveProjectById: (projectId: string) => Promise<ResolvedProject>): LanguageDocumentDisk {
  const absolute = async (projectId: string, filePath: string) =>
    resolveProjectFilePath(await resolveProjectById(projectId), filePath).absolutePath;
  const mtime = async (file: string) => {
    const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (stat && !stat.isFile()) throw new Error("The requested path is not a file.");
    return stat ? Math.trunc(stat.mtimeMs) : null;
  };
  return {
    async read(projectId, filePath) {
      const file = await absolute(projectId, filePath);
      const mtimeMs = await mtime(file);
      return mtimeMs === null ? null : { text: await fs.readFile(file, "utf8"), mtimeMs };
    },
    async write(projectId, filePath, text, expectedMtimeMs) {
      const file = await absolute(projectId, filePath);
      if (await mtime(file) !== expectedMtimeMs) return null;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text, "utf8");
      return { mtimeMs: (await mtime(file))! };
    },
    async rename(projectId, from, to) {
      const target = await absolute(projectId, to);
      if (await mtime(target) !== null) throw new Error(`${to} already exists.`);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(await absolute(projectId, from), target);
    },
  };
}

interface Document {
  projectId: string;
  path: string;
  current: LanguageDocumentText | null;
  observers: Set<(change: LanguageDocumentChange) => void>;
  reading: boolean;
  /** A disk change arrived during a read: read again once it settles. */
  stale: boolean;
}

const key = (projectId: string, filePath: string) => JSON.stringify([projectId, filePath]);

export default class WorkbenchProjectDocumentController {
  readonly #documents = new Map<string, Document>();

  constructor(private readonly disk: LanguageDocumentDisk, private readonly log: (subject: string, error: unknown) => void) {}

  /** The text follows disk until a draft is uploaded; `listener` hears every change, the first read included. */
  observe(projectId: string, filePath: string, listener: (change: LanguageDocumentChange) => void) {
    const document = this.#document(projectId, filePath);
    document.observers.add(listener);
    if (!document.current) this.#read(document);
    return {
      read: () => document.current,
      release: () => {
        document.observers.delete(listener);
        this.#forgetIfUnused(document);
      },
    };
  }

  /** Something under the project changed this file on disk. */
  diskChanged(projectId: string, filePath: string) {
    const document = this.#documents.get(key(projectId, filePath));
    if (document && !document.current?.draft) this.#read(document);
  }

  open(projectId: string, filePath: string, text: string, baseMtimeMs: number | null): LanguageDocumentOpenResult {
    const document = this.#document(projectId, filePath);
    if (document.current?.draft) return { ...this.#text(document.current), created: false };
    const next = { text, version: (document.current?.version ?? 0) + 1, draft: true, baseMtimeMs };
    this.#publish(document, next, null);
    return { ...this.#text(next), created: true };
  }

  edit(projectId: string, filePath: string, version: number, changes: readonly TextEdit[]): LanguageDocumentEditResult {
    const document = this.#documents.get(key(projectId, filePath));
    const current = document?.current;
    if (!document || !current?.draft) throw new Error("Upload the document's draft before editing it.");
    if (version !== current.version) return { accepted: false, ...this.#text(current) };
    const text = changes.reduce((result, change) => applyTextEdits(result, [change]), current.text);
    this.#publish(document, { ...current, text, version: current.version + 1 }, [...changes]);
    return { accepted: true, version: current.version + 1 };
  }

  discard(projectId: string, filePath: string) {
    const document = this.#documents.get(key(projectId, filePath));
    if (!document?.current?.draft) return;
    document.current = { ...document.current, draft: false };
    if (this.#forgetIfUnused(document)) return;
    // Observers hear the draft end even when the disk text matches it.
    this.#publish(document, document.current, []);
    this.#read(document);
  }

  /**
   * Draft documents take their edits as a new version; other files are edited on disk, refusing any that changed during the
   * edit. Renames run last. Returns the paths it could not apply.
   */
  async applyWorkspaceEdit(projectId: string, edit: LanguageWorkspaceEdit) {
    const failed: string[] = [];
    for (const file of edit.files) {
      if (file.external) { failed.push(file.path); continue; }
      const edits = file.edits.map(({ range, text }) => ({ range, text }));
      const document = this.#documents.get(key(projectId, file.path));
      if (document?.current?.draft) {
        this.#publish(document, { ...document.current, text: applyTextEdits(document.current.text, edits),
          version: document.current.version + 1 }, null);
        continue;
      }
      try {
        const disk = await this.disk.read(projectId, file.path);
        const written = await this.disk.write(projectId, file.path, applyTextEdits(disk?.text ?? "", edits), disk?.mtimeMs ?? null);
        if (!written) failed.push(file.path);
        else if (document) this.#read(document);
      } catch (error) {
        this.log(`workspace edit of ${file.path}`, error);
        failed.push(file.path);
      }
    }
    for (const rename of edit.renames) {
      try { await this.disk.rename(projectId, rename.from, rename.to); }
      catch (error) { this.log(`workspace rename of ${rename.from}`, error); failed.push(rename.from); }
    }
    return failed;
  }

  #text(document: LanguageDocumentText) {
    return { version: document.version, text: document.text, baseMtimeMs: document.baseMtimeMs };
  }

  #document(projectId: string, filePath: string) {
    const id = key(projectId, filePath);
    let document = this.#documents.get(id);
    if (!document) {
      document = { projectId, path: filePath, current: null, observers: new Set(), reading: false, stale: false };
      this.#documents.set(id, document);
    }
    return document;
  }

  /** Drafts stay without observers; disk-backed documents are dropped. Returns whether it was dropped. */
  #forgetIfUnused(document: Document) {
    if (document.observers.size || document.current?.draft) return false;
    if (this.#documents.get(key(document.projectId, document.path)) === document) this.#documents.delete(key(document.projectId, document.path));
    return true;
  }

  #read(document: Document) {
    if (document.reading) { document.stale = true; return; }
    document.reading = true;
    void (async () => {
      try {
        do {
          document.stale = false;
          let disk: Awaited<ReturnType<LanguageDocumentDisk["read"]>>;
          try { disk = await this.disk.read(document.projectId, document.path); }
          catch (error) { this.log(`read of ${document.path}`, error); disk = null; }
          if (document.stale || document.current?.draft) continue;
          const text = disk?.text ?? "";
          if (document.current && document.current.text === text) {
            document.current = { ...document.current, baseMtimeMs: disk?.mtimeMs ?? null };
            continue;
          }
          this.#publish(document, { text, version: (document.current?.version ?? 0) + 1, draft: false, baseMtimeMs: disk?.mtimeMs ?? null }, null);
        } while (document.stale);
      } finally {
        document.reading = false;
      }
    })();
  }

  #publish(document: Document, next: LanguageDocumentText, changes: TextEdit[] | null) {
    document.current = next;
    for (const observer of document.observers) observer({ document: next, changes });
  }
}
