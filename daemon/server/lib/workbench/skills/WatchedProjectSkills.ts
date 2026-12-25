/*
 * Exports:
 * - WatchedProjectSkillsOptions: the uncached project skill reader and the off-loop watch trusted to report its changes.
 * - default WatchedProjectSkills: one read of each project's skill layers, kept until a watched skill folder changes.
 */
import path from "node:path";

import watchOffLoop from "../../off-loop-watch";
import { listProjectSkillsFromRoot } from "../project/project-agents-folder";
import type { WorkbenchProjectSkills } from "./skill-discovery";

export interface WatchedProjectSkillsOptions {
  read?: (root: string) => Promise<WorkbenchProjectSkills>;
  watch?: typeof watchOffLoop;
}

/** The folders `listProjectSkillsFromRoot` reads, each watched whole; the root watch hears them appear or vanish. */
const SKILL_FOLDERS = [".agents", ".agents.local"];

interface Entry {
  readonly closes: (() => void)[];
  dropped: boolean;
  value: Promise<WorkbenchProjectSkills> | null;
}

function isSkillFolderName(name: string) {
  const folder = name.split(/[\\/]/u)[0]!.toLowerCase();
  return SKILL_FOLDERS.includes(folder);
}

/**
 * Message answers, approvals and steers read a project's skill list at every input boundary; on a slow disk those reads
 * held answers for tens of seconds. A cached list is dropped by any change, unnamed event or watch failure, and is only
 * read once its watches are live, so a change can never hide behind it.
 */
export default class WatchedProjectSkills {
  readonly #entries = new Map<string, Entry>();
  readonly #read: (root: string) => Promise<WorkbenchProjectSkills>;
  readonly #watch: typeof watchOffLoop;
  #disposed = false;

  constructor(options: WatchedProjectSkillsOptions = {}) {
    this.#read = options.read ?? listProjectSkillsFromRoot;
    this.#watch = options.watch ?? watchOffLoop;
  }

  async read(rootDir: string): Promise<WorkbenchProjectSkills> {
    const root = path.resolve(rootDir);
    if (this.#disposed) return await this.#read(root);
    const entry = this.#entries.get(root) ?? this.#start(root);
    return await entry.value!;
  }

  dispose() {
    this.#disposed = true;
    for (const [root, entry] of [...this.#entries]) this.#drop(root, entry);
  }

  #start(root: string) {
    const entry: Entry = { closes: [], dropped: false, value: null };
    this.#entries.set(root, entry);
    const drop = () => this.#drop(root, entry);
    const rootWatch = this.#watch(root, { recursive: false }, name => {
      if (name === null || isSkillFolderName(name)) drop();
    }, drop);
    // A missing folder cannot be watched; the root watch hears it being created.
    const folderWatches = SKILL_FOLDERS.map(folder => this.#watch(path.join(root, folder), { recursive: true }, drop, () => undefined));
    entry.closes.push(rootWatch.close, ...folderWatches.map(watch => watch.close));
    if (entry.dropped) this.#drop(root, entry);
    entry.value = Promise.all([rootWatch.ready, ...folderWatches.map(watch => watch.ready)])
      .then(async () => await this.#read(root));
    entry.value.catch(drop);
    return entry;
  }

  #drop(root: string, entry: Entry) {
    entry.dropped = true;
    if (this.#entries.get(root) === entry) this.#entries.delete(root);
    for (const close of entry.closes.splice(0)) close();
  }
}
