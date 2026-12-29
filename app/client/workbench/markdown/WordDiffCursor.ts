/*
 * Exports:
 * - WordDiffPiece: one run of rendered text and whether the word diff changed it.
 * - WordDiffMark: the element a side's changed words render as.
 * - default WordDiffCursor: walks one side of a suggestion's rendered text in document order and marks the words the
 *   other side lacks; `diff` records both sides by rendering them once, then returns cursors for the real render.
 */

import { diffWords, type TextSpan } from "../editor/text-diff";

export interface WordDiffPiece {
  changed: boolean;
  text: string;
}

export type WordDiffMark = "delete" | "insert";

/** Each run starts on its own line, so words drawn by separate runs or blocks never merge into one token. */
const RUN_SEPARATOR = "\n";
/** Atoms (chips, mentions, images) stand in the diffed text as one private-use character per distinct identity. */
const FIRST_ATOM_CODE = 0xe000;

/** A span cut at a run's edge may end on the whitespace that joined it to the next run; that whitespace stays unmarked. */
function pushChanged(pieces: WordDiffPiece[], text: string) {
  const [, lead = "", core = "", trail = ""] = /^(\s*)(.*?)(\s*)$/su.exec(text) ?? [];
  if (lead) pieces.push({ changed: false, text: lead });
  if (core) pieces.push({ changed: true, text: core });
  if (trail) pieces.push({ changed: false, text: trail });
}

export default class WordDiffCursor {
  readonly mark: WordDiffMark;
  readonly #atoms: Map<string, string>;
  /** Null while recording a side's text. */
  readonly #spans: readonly TextSpan[] | null;
  #recorded = "";
  #offset = 0;

  private constructor(mark: WordDiffMark, atoms: Map<string, string>, spans: readonly TextSpan[] | null) {
    this.mark = mark;
    this.#atoms = atoms;
    this.#spans = spans;
  }

  static diff(renderRemoved: (cursor: WordDiffCursor) => unknown, renderAdded: (cursor: WordDiffCursor) => unknown) {
    const atoms = new Map<string, string>();
    const removed = new WordDiffCursor("delete", atoms, null);
    const added = new WordDiffCursor("insert", atoms, null);
    renderRemoved(removed);
    renderAdded(added);
    const { deleted, inserted } = diffWords(removed.#recorded, added.#recorded);
    return {
      added: new WordDiffCursor("insert", atoms, inserted),
      removed: new WordDiffCursor("delete", atoms, deleted),
    };
  }

  /** Where this run starts in the side's diffed text; runs past the recorded end (drawn later) read as unchanged. */
  #advance(text: string) {
    const start = this.#offset + RUN_SEPARATOR.length;
    this.#offset = start + text.length;
    if (!this.#spans) this.#recorded += RUN_SEPARATOR + text;
    return start;
  }

  text(text: string): WordDiffPiece[] {
    const start = this.#advance(text);
    if (!this.#spans) return [{ changed: false, text }];
    const end = start + text.length;
    const pieces: WordDiffPiece[] = [];
    let at = start;
    for (const span of this.#spans) {
      if (span.end <= at) continue;
      if (span.start >= end) break;
      const from = Math.max(span.start, at);
      const to = Math.min(span.end, end);
      if (from > at) pieces.push({ changed: false, text: text.slice(at - start, from - start) });
      pushChanged(pieces, text.slice(from - start, to - start));
      at = to;
    }
    if (at < end) pieces.push({ changed: false, text: text.slice(at - start) });
    return pieces;
  }

  /** Whether an indivisible token, compared whole by its identity, is one the other side lacks. */
  atom(identity: string) {
    let placeholder = this.#atoms.get(identity);
    if (placeholder === undefined) {
      placeholder = String.fromCharCode(FIRST_ATOM_CODE + this.#atoms.size);
      this.#atoms.set(identity, placeholder);
    }
    const start = this.#advance(placeholder);
    return this.#spans?.some((span) => span.start <= start && span.end > start) ?? false;
  }
}
