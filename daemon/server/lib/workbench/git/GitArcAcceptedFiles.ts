/*
 * Exports:
 * - GitArcAcceptedFilesPorts: one repository's write-stamp token, every live claim's held files and their baseline bytes.
 * - GitArcAcceptedFileView: one folder's files that live claims hold, with their accepted text.
 * - default GitArcAcceptedFiles: keep one repository's base held view while its write stamp is unchanged, and serve folder
 *   views of it whose accepted reads are shared per baseline.
 */
import path from "node:path";

export interface GitArcAcceptedFilesPorts {
  /** Changes whenever a write lease on the worktree is granted; null when unstamped, so every view rereads. */
  readStamp(): Promise<string | null>;
  /** Every live claim's held files (repository-relative) and the baseline holding their accepted bytes. */
  readHeld(): Promise<{ baseline: string; paths: readonly string[] }>;
  /** Baseline bytes at `paths`; null where the baseline has no file. */
  readBaseline(baseline: string, paths: readonly string[]): Promise<ReadonlyMap<string, Buffer | null>>;
}

/** Paths are relative to the folder the view was read for. */
export interface GitArcAcceptedFileView {
  holds(relativePath: string): boolean;
  /** Null when acceptance has no such file: a claimed file not yet accepted. */
  readAccepted(relativePath: string): Promise<string | null>;
  /** Held files anywhere beneath `relativeDirectory` ("" for the whole folder). */
  heldUnder(relativeDirectory: string): string[];
}

interface HeldSnapshot {
  baseline: string;
  paths: ReadonlySet<string>;
}

function joinPosix(prefix: string, relativePath: string) {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
  return prefix && normalized ? `${prefix}/${normalized}` : prefix || normalized;
}

export default class GitArcAcceptedFiles {
  #held: { stamp: string; snapshot: Promise<HeldSnapshot> } | null = null;
  #accepted = new Map<string, Promise<string | null>>();
  #acceptedBaseline: string | null = null;

  constructor(private readonly repoRoot: string, private readonly ports: GitArcAcceptedFilesPorts) {}

  async view(folder: string): Promise<GitArcAcceptedFileView> {
    const prefix = path.relative(this.repoRoot, folder).split(path.sep).join("/");
    if (prefix === ".." || prefix.startsWith("../") || path.isAbsolute(prefix)) {
      throw new Error(`Folder ${folder} is outside repository ${this.repoRoot}.`);
    }
    const { baseline, paths } = await this.#snapshot();
    const repositoryPath = (relativePath: string) => joinPosix(prefix, relativePath);
    return {
      holds: relativePath => paths.has(repositoryPath(relativePath)),
      readAccepted: async relativePath => await this.#readAccepted(baseline, repositoryPath(relativePath)),
      heldUnder: relativeDirectory => {
        const directory = repositoryPath(relativeDirectory);
        const start = directory ? `${directory}/` : "";
        const offset = prefix ? prefix.length + 1 : 0;
        return [...paths].filter(held => held.startsWith(start)).map(held => held.slice(offset));
      },
    };
  }

  /**
   * The stamp is read before the held paths: a write landing between them only makes the next view reread, while the
   * reverse order could keep pre-write claims under the post-write stamp.
   */
  async #snapshot() {
    const stamp = await this.ports.readStamp();
    if (stamp !== null && this.#held?.stamp === stamp) return await this.#held.snapshot;
    const snapshot = this.ports.readHeld().then(({ baseline, paths }) => ({ baseline, paths: new Set(paths) }));
    if (stamp !== null) {
      const entry = { stamp, snapshot };
      this.#held = entry;
      snapshot.catch(() => { if (this.#held === entry) this.#held = null; });
    }
    return await snapshot;
  }

  /** Baselines are immutable, so reads are kept until the baseline moves on. */
  #readAccepted(baseline: string, repositoryPath: string) {
    if (this.#acceptedBaseline !== baseline) {
      this.#accepted.clear();
      this.#acceptedBaseline = baseline;
    }
    let read = this.#accepted.get(repositoryPath);
    if (!read) {
      read = this.ports.readBaseline(baseline, [repositoryPath]).then(bytes => {
        const contents = bytes.get(repositoryPath);
        return contents ? contents.toString("utf8") : null;
      });
      this.#accepted.set(repositoryPath, read);
      read.catch(() => { if (this.#accepted.get(repositoryPath) === read) this.#accepted.delete(repositoryPath); });
    }
    return read;
  }
}
