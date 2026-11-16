/*
 * Exports:
 * - default GitArcReplayTree: a replay step's working tree as file edits over the tree it started on, read path by path
 *   and written once, so merging many sources into one step costs one tree write instead of one per source.
 */
import GitTreeObjects, { isTree, type GitTreeEdit } from "./GitTreeObjects";

function ancestors(file: string) {
  const parents: string[] = [];
  for (let index = file.indexOf("/"); index >= 0; index = file.indexOf("/", index + 1)) parents.push(file.slice(0, index));
  return parents;
}

export default class GitArcReplayTree {
  readonly #edits = new Map<string, GitTreeEdit>();
  /** Folders some non-null edit sits beneath. */
  readonly #editedFolders = new Set<string>();
  #written: string | null;

  constructor(private readonly trees: GitTreeObjects, private readonly start: string) {
    this.#written = start;
  }

  /** Each file's current entry, null when absent (a folder at the path reads as absent). */
  async entries(paths: readonly string[]) {
    const unedited = paths.filter(file => !this.#edits.has(file));
    const fromStart = unedited.length ? await this.trees.entriesAt(this.start, unedited) : new Map<string, GitTreeEdit>();
    return new Map(paths.map(file => [file, this.#edits.has(file) ? this.#edits.get(file)! : fromStart.get(file) ?? null]));
  }

  set(edits: ReadonlyMap<string, GitTreeEdit>) {
    if (!edits.size) return;
    for (const [file, edit] of edits) {
      this.#edits.set(file, edit);
      if (edit) for (const parent of ancestors(file)) this.#editedFolders.add(parent);
    }
    this.#written = null;
  }

  /**
   * Files a file entry cannot be placed at without a file/folder swap: the path holds a folder, or one of its parents
   * is a file. A folder emptied by edits still counts, which only ever sends a path down the careful route.
   */
  async collisions(files: readonly string[]) {
    if (!files.length) return new Set<string>();
    const probes = [...new Set(files.flatMap(file => [file, ...ancestors(file)]))];
    const atStart = await this.trees.entriesAt(this.start, probes, { folders: true });
    const isFile = (candidate: string) => this.#edits.has(candidate)
      ? this.#edits.get(candidate) !== null
      : Boolean(atStart.get(candidate)) && !isTree(atStart.get(candidate));
    const isFolder = (candidate: string) => this.#editedFolders.has(candidate)
      || (isTree(atStart.get(candidate)) && !this.#edits.get(candidate));
    return new Set(files.filter(file => isFolder(file) || ancestors(file).some(isFile)));
  }

  /** Whether placing `files` could swap a file and a folder: one sits under another, or under or over the state's. */
  async mayCollide(files: readonly string[]) {
    const changing = new Set(files);
    if (files.some(file => ancestors(file).some(parent => changing.has(parent)))) return true;
    return (await this.collisions(files)).size > 0;
  }

  async write() {
    this.#written ??= await this.trees.withEdits(this.start, this.#edits);
    return this.#written;
  }
}
