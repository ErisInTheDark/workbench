/*
 * Exports:
 * - threadMomentKinds: each moment kind's name and glyph, and the kind a reader filters it under when not its own.
 * - threadMomentFilterKind: the kind a moment is shown or hidden with.
 * - THREAD_MOMENT_FILTER_KINDS: the kinds a reader can pick between.
 * - toggleThreadMomentPick: pick or drop one kind of the list's narrowing.
 * - threadMomentText: the one line a moment shows.
 * - threadMomentToward: which way a moment lies from the moments at the reader's place.
 */
import type { ReactElement } from "react";

import { THREAD_MOMENT_KINDS, type ThreadMoment, type ThreadMomentKind } from "workbench-shared/workbench/thread/thread-moments";
import {
  FlagIcon, MessageCircleIcon, MessageCircleQuestionMarkIcon, OctagonXIcon, ScrollIcon, type IconProps,
} from "../../workbench-icons";

export const threadMomentKinds: Readonly<Record<ThreadMomentKind, {
  readonly label: string;
  readonly Icon: (props: IconProps) => ReactElement;
  readonly filedUnder?: ThreadMomentKind;
}>> = {
  userMessage: { label: "Message", Icon: MessageCircleIcon },
  userSteer: { label: "Steer", Icon: MessageCircleIcon, filedUnder: "userMessage" },
  plan: { label: "Plan", Icon: ScrollIcon },
  questionnaireAnswer: { label: "Answer", Icon: MessageCircleQuestionMarkIcon },
  completed: { label: "Completed", Icon: FlagIcon },
  stopped: { label: "Stopped", Icon: OctagonXIcon },
};

export function threadMomentFilterKind(kind: ThreadMomentKind) {
  return threadMomentKinds[kind].filedUnder ?? kind;
}

/** The kinds a reader can pick between. */
export const THREAD_MOMENT_FILTER_KINDS = THREAD_MOMENT_KINDS.filter(kind => threadMomentFilterKind(kind) === kind);

/**
 * Picking kinds narrows the list to them; no pick shows every kind. Picking the last unpicked kind, or dropping the
 * last picked one, is back to no pick.
 */
export function toggleThreadMomentPick(picked: ReadonlySet<ThreadMomentKind>, kind: ThreadMomentKind): ReadonlySet<ThreadMomentKind> {
  const next = new Set(picked);
  if (!next.delete(kind)) next.add(kind);
  return next.size === THREAD_MOMENT_FILTER_KINDS.length ? new Set() : next;
}

/** A turn's ending has no line of its own, so its kind names it. */
export function threadMomentText(moment: ThreadMoment) {
  return moment.summary || threadMomentKinds[moment.kind].label;
}

/** `moments` is oldest first; with no known place the reader is taken to be at the thread's end. */
export function threadMomentToward(moments: readonly ThreadMoment[], nearbyIds: ReadonlySet<number>, moment: ThreadMoment) {
  const here = moments.findLastIndex(candidate => nearbyIds.has(candidate.id));
  return here < 0 || moments.indexOf(moment) <= here ? "up" as const : "down" as const;
}
