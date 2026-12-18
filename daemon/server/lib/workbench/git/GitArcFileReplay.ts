/*
 * Exports:
 * - default GitArcFileReplay: merges a replay step's sources file by file. Files never affect each other's merges (they
 *   are path by path, without renames), so each file advances along its own chain of touching sources and every file
 *   that needs Git merges in one call per round; a careful run instead takes one source at a time against the whole
 *   state, for steps where a file and a folder may swap. Either way the outcome is what replaying the sources in order
 *   gives: done, paused at the first source with an unsettled conflict, or rewound.
 * - GitArcFileTouch: one source's change to one file.
 * - GitArcReplayConflict: a conflicting file at one source, for the caller to settle.
 * - GitArcConflictDecision: how the caller settles it.
 * - GitArcFileReplayOutcome: what the step's sources produced.
 * - settleFile: whether a file's three sides need a merge, or one side wins outright.
 * - sameEntry: whether two entries are the same file (or both absent).
 * - conflictTriple: a conflicting merge's identity by its inputs, which remembered hand resolutions key on.
 */
import type GitArcPathMerges from "./GitArcPathMerges";
import type { GitArcPathSides } from "./GitArcPathMerges";
import type GitArcReplayTree from "./GitArcReplayTree";
import type { GitTreeEdit } from "./GitTreeObjects";

export interface GitArcFileTouch {
  base: GitTreeEdit;
  file: string;
  theirs: GitTreeEdit;
}

export interface GitArcReplayConflict {
  file: string;
  sides: GitArcPathSides;
  source: number;
  /** The file would land where the state holds a folder, or under a file; Git was never asked. */
  structural: boolean;
  triple: string;
}

export type GitArcConflictDecision =
  | { settle: "edit"; edit: GitTreeEdit; reused: boolean }
  | { settle: "carry"; mode: "defer" | "defer-whole" }
  | { settle: "pause"; reason: string | null }
  | { settle: "rewind"; to: number };

export type GitArcFileReplayOutcome =
  | { kind: "done"; carried: Map<string, "defer" | "defer-whole">; reused: string[]; versions: Map<string, GitTreeEdit> }
  | {
    kind: "pause";
    /** Files changed before the paused source, then also by it (conflicts with their markers). */
    before: Map<string, GitTreeEdit>;
    conflicts: string[];
    merged: Map<string, GitTreeEdit>;
    reason: string | null;
    source: number;
    triples: Record<string, string>;
  }
  | { kind: "rewind"; file: string; to: number };

const NO_BLOB = "-";

export function sameEntry(left: GitTreeEdit, right: GitTreeEdit) {
  return left?.id === right?.id && left?.mode === right?.mode;
}

/** A file only one side changed takes that side without merging. */
export function settleFile({ base, ours, theirs }: GitArcPathSides): "ours" | "theirs" | "merge" {
  if (sameEntry(ours, base)) return "theirs";
  if (sameEntry(theirs, base) || sameEntry(ours, theirs)) return "ours";
  return "merge";
}

interface Link extends GitArcFileTouch {
  source: number;
}

interface Event {
  marked: Map<string, GitTreeEdit>;
  reason: string | null;
  rewind: { file: string; to: number } | null;
  triples: Record<string, string>;
  unsettled: string[];
}

export default class GitArcFileReplay {
  readonly #chains = new Map<string, Link[]>();
  readonly #next = new Map<string, number>();
  readonly #current = new Map<string, GitTreeEdit>();
  /** Each file's version after each source that touched it, in order. */
  readonly #history = new Map<string, Array<{ after: GitTreeEdit; source: number }>>();
  readonly #carried = new Map<string, "defer" | "defer-whole">();
  readonly #reused: string[] = [];
  readonly #events = new Map<number, Event>();
  /** Files whose chain ended at an unsettled conflict or a rewind. */
  readonly #stopped = new Set<string>();
  #start = new Map<string, GitTreeEdit>();
  #earliest = Infinity;

  constructor(
    private readonly state: GitArcReplayTree,
    private readonly merges: GitArcPathMerges,
    private readonly decide: (conflict: GitArcReplayConflict) => Promise<GitArcConflictDecision>,
  ) {}

  /** Replays `sources` (each source's touches, in source order) onto the state; a careful run also writes it per source. */
  async run(sources: ReadonlyArray<readonly GitArcFileTouch[]>, careful: boolean): Promise<GitArcFileReplayOutcome> {
    sources.forEach((touches, source) => {
      for (const touch of touches) this.#chains.set(touch.file, [...this.#chains.get(touch.file) ?? [], { ...touch, source }]);
    });
    const files = [...this.#chains.keys()];
    const start = await this.state.entries(files);
    this.#start = start;
    for (const file of files) {
      this.#current.set(file, start.get(file)!);
      this.#next.set(file, 0);
    }
    if (careful) {
      for (let source = 0; source < sources.length && source <= this.#earliest; source++) {
        const before = new Map(this.#current);
        await this.#round(source);
        this.state.set(new Map(sources[source]!.map(({ file }) => [file, this.#current.get(file)!] as const)
          .filter(([file, after]) => !sameEntry(after, before.get(file)!))));
      }
    } else {
      while (await this.#round(null));
    }
    return this.#outcome(start);
  }

  #pending(file: string, through: number | null) {
    const link = this.#chains.get(file)![this.#next.get(file)!];
    if (!link || this.#stopped.has(file) || link.source > this.#earliest || (through !== null && link.source !== through)) return null;
    return this.#carried.get(file) === "defer-whole" ? { ...link, skip: true } : { ...link, skip: false };
  }

  #advance(file: string, source: number, after: GitTreeEdit) {
    this.#current.set(file, after);
    this.#history.set(file, [...this.#history.get(file) ?? [], { after, source }]);
    this.#next.set(file, this.#next.get(file)! + 1);
  }

  #event(source: number) {
    let event = this.#events.get(source);
    if (!event) {
      event = { marked: new Map(), reason: null, rewind: null, triples: {}, unsettled: [] };
      this.#events.set(source, event);
    }
    this.#earliest = Math.min(this.#earliest, source);
    return event;
  }

  /** Advances files to their next merge, merges them together, and settles the conflicts; false once nothing moved. */
  async #round(through: number | null) {
    const divergent = new Map<string, { link: Link; sides: GitArcPathSides }>();
    let moved = false;
    for (const file of this.#chains.keys()) {
      for (let link = this.#pending(file, through); link; link = this.#pending(file, through)) {
        const sides = { base: link.base, ours: this.#current.get(file)!, theirs: link.theirs };
        const outcome = link.skip ? "ours" : settleFile(sides);
        if (outcome === "merge") {
          divergent.set(file, { link, sides });
          break;
        }
        moved = true;
        this.#advance(file, link.source, outcome === "theirs" ? sides.theirs : sides.ours);
        if (through !== null) break;
      }
    }
    const conflicts: GitArcReplayConflict[] = [];
    const marked = new Map<string, GitTreeEdit>();
    if (through !== null) {
      const placing = [...this.#chains.keys()].filter(file => divergent.has(file)
        || (this.#history.get(file)?.at(-1)?.source === through && this.#current.get(file)));
      for (const file of await this.state.collisions(placing)) {
        const link = this.#chains.get(file)!.find(({ source }) => source === through)!;
        const ours = this.#history.get(file)!.at(-2)?.after ?? this.#start.get(file)!;
        const sides = divergent.get(file)?.sides ?? { base: link.base, ours, theirs: link.theirs };
        if (!divergent.delete(file)) {
          // Undo the clean placement: the structural conflict settles from the state before it.
          this.#history.get(file)!.pop();
          this.#next.set(file, this.#next.get(file)! - 1);
          this.#current.set(file, sides.ours);
        }
        conflicts.push({ file, sides, source: through, structural: true, triple: conflictTriple(file, sides) });
      }
    }
    if (divergent.size) {
      moved = true;
      const merged = await this.merges.mergeFiles(false, new Map([...divergent].map(([file, { sides }]) => [file, sides])));
      const conflicted = new Set(merged.conflictedPaths.length || !merged.unsupportedConflictTypes.length ? merged.conflictedPaths : divergent.keys());
      for (const [file, { link, sides }] of divergent) {
        if (!conflicted.has(file)) {
          this.#advance(file, link.source, merged.entries.get(file) ?? null);
          continue;
        }
        marked.set(file, merged.entries.get(file) ?? null);
        conflicts.push({ file, sides, source: link.source, structural: false, triple: conflictTriple(file, sides) });
      }
    }
    const favoring = new Map<string, { sides: GitArcPathSides; source: number }>();
    for (const conflict of conflicts.sort((left, right) => left.source - right.source || left.file.localeCompare(right.file))) {
      const { file, sides, source } = conflict;
      const decision = await this.decide(conflict);
      if (decision.settle === "edit") {
        if (decision.reused) this.#reused.push(file);
        this.#advance(file, source, decision.edit);
      } else if (decision.settle === "carry") {
        if (!this.#carried.has(file) || decision.mode === "defer-whole") this.#carried.set(file, decision.mode);
        if (decision.mode === "defer") favoring.set(file, { sides, source });
        else this.#advance(file, source, sides.ours);
      } else {
        this.#stopped.add(file);
        const event = this.#event(source);
        if (decision.settle === "rewind") event.rewind ??= { file, to: decision.to };
        else {
          event.unsettled.push(file);
          event.triples[file] = conflict.triple;
          if (marked.has(file)) event.marked.set(file, marked.get(file)!);
          if (decision.reason !== null) event.reason = decision.reason;
        }
      }
    }
    if (favoring.size) {
      // Overlapping hunks keep the current side; the rest of the incoming change still lands.
      const favored = await this.merges.mergeFiles(true, new Map([...favoring].map(([file, { sides }]) => [file, sides])));
      const unresolved = new Set(favored.conflictedPaths);
      for (const [file, { sides, source }] of favoring) this.#advance(file, source, unresolved.has(file) ? sides.ours : favored.entries.get(file) ?? null);
    }
    return moved;
  }

  #outcome(start: ReadonlyMap<string, GitTreeEdit>): GitArcFileReplayOutcome {
    const changed = (pick: (file: string) => GitTreeEdit) => new Map([...this.#chains.keys()]
      .map(file => [file, pick(file)] as const).filter(([file, entry]) => !sameEntry(entry, start.get(file)!)));
    if (this.#earliest === Infinity) {
      return { kind: "done", carried: this.#carried, reused: this.#reused, versions: changed(file => this.#current.get(file)!) };
    }
    const source = this.#earliest;
    const event = this.#events.get(source)!;
    if (event.rewind) return { kind: "rewind", ...event.rewind };
    const versionAt = (file: string, upTo: number) => this.#history.get(file)?.findLast(({ source: at }) => at <= upTo)?.after ?? start.get(file)!;
    const before = changed(file => versionAt(file, source - 1));
    const merged = new Map([...changed(file => versionAt(file, source)), ...event.marked]);
    return {
      kind: "pause", before, conflicts: event.unsettled.sort((left, right) => left.localeCompare(right)), merged,
      reason: event.reason, source, triples: event.triples,
    };
  }
}

export function conflictTriple(file: string, sides: GitArcPathSides) {
  return `${file}\0${[sides.base, sides.ours, sides.theirs].map(entry => entry?.id ?? NO_BLOB).join(":")}`;
}
