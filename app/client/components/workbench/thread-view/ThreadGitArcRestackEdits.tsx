/*
 * Exports:
 * - GitArcRestackEdit/GitArcRestackSummary: what one restack did, by proposal title.
 * - summarizeGitArcRestack: read drops, strips and folds (whole, split or unmoved, and what merely rebased) out of a restack's outcomes.
 * - createThreadGitArcRestackCounts: those edits counted by kind (drops, strips, folds, failed folds, rebases), for the card's line.
 * - default ThreadGitArcRestackEdits: those edits as rows, tucking exact paths and rebased titles into inner disclosures.
 */
"use client";

import type { ReactNode } from "react";

import type { GitArcRestackResult } from "workbench-shared/workbench/git/git-arc-restack";
import Disclosure, { DisclosureStaticRow } from "../../ui/Disclosure";
import { GitArcFoldIcon, GitRebaseIcon, MinusIcon, Trash2Icon } from "../workbench-icons";
import { GitArcClaimIcon } from "./GitArcIcon";
import ThreadClaimedFileList from "./ThreadClaimedFileList";
import type { ThreadGitArcLineCount } from "./ThreadGitArcCollapsedSummary";

export type GitArcRestackEdit =
  | { kind: "drop"; title: string }
  | { kind: "strip"; paths: readonly string[]; title: string }
  /** `kept` lists files a partial fold left at the source; `into` is null when nothing could move. */
  | { into: string | null; kept: readonly string[]; kind: "fold"; title: string };

export interface GitArcRestackSummary {
  edits: GitArcRestackEdit[];
  rebased: string[];
  releasedClaims: readonly string[];
}

export function summarizeGitArcRestack({ proposals, releasedClaims }: GitArcRestackResult): GitArcRestackSummary {
  // A fold's target is published under a new id; its replaced outcome names it.
  const replacementTitles = new Map(proposals.flatMap(outcome => outcome.status === "replaced" ? [[outcome.replacementId, outcome.title] as const] : []));
  const titleOf = (id: string) => replacementTitles.get(id) ?? proposals.find(({ proposalId }) => proposalId === id)?.title ?? id;
  const drops: GitArcRestackEdit[] = [];
  const strips: GitArcRestackEdit[] = [];
  const folds: GitArcRestackEdit[] = [];
  const rebased: string[] = [];
  for (const outcome of proposals) {
    if (outcome.status === "rebased") rebased.push(outcome.title);
    else if (outcome.status === "rescinded") drops.push({ kind: "drop", title: outcome.title });
    else if (outcome.status === "unmoved") folds.push({ into: null, kept: outcome.kept, kind: "fold", title: outcome.title });
    else {
      if (outcome.stripped.length) strips.push({ kind: "strip", paths: outcome.stripped, title: outcome.title });
      if (outcome.status === "superseded") folds.push({ into: titleOf(outcome.replacementId), kept: [], kind: "fold", title: outcome.title });
      if (outcome.status === "split") folds.push({ into: titleOf(outcome.replacementId), kept: outcome.kept, kind: "fold", title: outcome.title });
    }
  }
  return { edits: [...drops, ...strips, ...folds], rebased, releasedClaims };
}

const ROW_TEXT = "text-[0.92em] leading-[1.6] text-fg/muted";
const ICON_SIZE = 14;

const Title = ({ children }: { children: string }) => <b className="font-medium text-text">{children}</b>;
const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

function editText(edit: GitArcRestackEdit): ReactNode {
  if (edit.kind === "drop") return <>Dropped <Title>{edit.title}</Title></>;
  if (edit.kind === "strip") return <>Stripped {files(edit.paths.length)} from <Title>{edit.title}</Title></>;
  if (edit.into === null) return <>Couldn't fold <Title>{edit.title}</Title>, kept {files(edit.kept.length)}</>;
  return <>Folded <Title>{edit.title}</Title> into <Title>{edit.into}</Title>{edit.kept.length ? `, kept ${files(edit.kept.length)}` : null}</>;
}

/** Files the full body lists under an edit's row. */
function editPaths(edit: GitArcRestackEdit) {
  if (edit.kind === "strip") return edit.paths;
  return edit.kind === "fold" ? edit.kept : [];
}

const EDIT_ICONS = {
  drop: <Trash2Icon size={ICON_SIZE} />,
  fold: <GitArcFoldIcon size={ICON_SIZE} />,
  strip: <MinusIcon size={ICON_SIZE} />,
} satisfies Record<GitArcRestackEdit["kind"], ReactNode>;

/** Every non-empty kind of edit, in the order the rows list them, then what merely rebased. */
export function createThreadGitArcRestackCounts({ edits, rebased }: GitArcRestackSummary): ThreadGitArcLineCount[] {
  const count = (test: (edit: GitArcRestackEdit) => boolean) => edits.filter(test).length;
  const entry = (value: number, icon: ReactNode, noun: string): ThreadGitArcLineCount => ({ count: value, icon, label: value === 1 ? noun : `${noun}s` });
  return [
    entry(count(edit => edit.kind === "drop"), EDIT_ICONS.drop, "drop"),
    entry(count(edit => edit.kind === "strip"), EDIT_ICONS.strip, "strip"),
    entry(count(edit => edit.kind === "fold" && edit.into !== null), EDIT_ICONS.fold, "fold"),
    entry(count(edit => edit.kind === "fold" && edit.into === null), EDIT_ICONS.fold, "failed fold"),
    entry(rebased.length, <GitRebaseIcon size={ICON_SIZE} />, "rebase"),
  ].filter(entry => entry.count > 0);
}

/** A row whose details stay folded until asked for; icons line up with static rows because the chevron trails. */
function DetailRow({ children, icon, summary }: { children: ReactNode; icon: ReactNode; summary: ReactNode }) {
  return (
    <Disclosure chevronSide="end" className="py-0.5" contentClassName="pl-6" leading={icon} summary={summary} summaryClassName={ROW_TEXT}>
      {children}
    </Disclosure>
  );
}

export default function ThreadGitArcRestackEdits({ summary }: { summary: GitArcRestackSummary }) {
  return (
    <div className="space-y-0.5 py-1.5" data-thread-git-arc-restack="true">
      {summary.edits.map((edit, index) => editPaths(edit).length ? (
        <DetailRow icon={EDIT_ICONS[edit.kind]} key={index} summary={editText(edit)}>
          <ThreadClaimedFileList inset={false} marker="dirty" paths={editPaths(edit)} />
        </DetailRow>
      ) : (
        <DisclosureStaticRow className="!py-0.5" key={index} marker={EDIT_ICONS[edit.kind]} summary={editText(edit)} summaryClassName={ROW_TEXT} />
      ))}
      {summary.rebased.length ? (
        <DetailRow icon={<GitRebaseIcon size={ICON_SIZE} />} summary={`Rebased ${summary.rebased.length} ${summary.rebased.length === 1 ? "proposal" : "proposals"}`}>
          <ul className="m-0 list-none space-y-0.5 p-0 py-1 text-[0.86em] text-fg/muted">
            {summary.rebased.map((title, index) => <li className="truncate" key={index}>{title}</li>)}
          </ul>
        </DetailRow>
      ) : null}
      {summary.releasedClaims.length ? (
        <DetailRow icon={<GitArcClaimIcon size={ICON_SIZE} />} summary={`Returned ${files(summary.releasedClaims.length)} to claims`}>
          <ThreadClaimedFileList inset={false} marker="claimed" paths={summary.releasedClaims} />
        </DetailRow>
      ) : null}
    </div>
  );
}
