/*
 * Exports:
 * - default ThreadGitArcHistoryReport: where a stack history session stands, as rows: a pause's reason and scratch files,
 *   the top tree check and apply refusals, the rebuilt layers with totals and notes, or what an apply moved. A closed
 *   card's preview shows only the rows that decide the next step.
 */
"use client";

import type { ReactNode } from "react";

import type { GitArcHistoryReport } from "workbench-shared/workbench/git/git-arc-history";
import Disclosure, { DisclosureStaticRow } from "../../ui/Disclosure";
import { CheckIcon, CircleAlertIcon, GitArcStackIcon, SquareArrowRightEnterIcon, XIcon } from "../workbench-icons";
import { GitArcClaimIcon, GitArcWaitIcon } from "./GitArcIcon";
import ThreadClaimedFileList from "./ThreadClaimedFileList";
import { ThreadFileChangeTotals } from "./ThreadFileChangeItem";

const ROW_TEXT = "text-[0.92em] leading-[1.6] text-fg/muted";
const ICON_SIZE = 14;
const PREVIEW_FILES = 3;

const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

function Row({ danger = false, icon, children }: { danger?: boolean; icon: ReactNode; children: ReactNode }) {
  return (
    <DisclosureStaticRow
      className="!py-0.5"
      marker={icon}
      summary={children}
      summaryClassName={`${ROW_TEXT} ${danger ? "!text-danger" : ""}`}
    />
  );
}

function Paused({ preview, report }: { preview: boolean; report: GitArcHistoryReport }) {
  const paused = report.paused!;
  const conflicts = preview ? paused.files.slice(0, PREVIEW_FILES) : paused.files;
  return (
    <>
      <Row icon={<GitArcWaitIcon size={ICON_SIZE} />}>
        {report.phase === "held" ? "Held before" : "Paused at"} step {paused.step}, <b className="font-medium text-text">{paused.title}</b>
      </Row>
      {paused.reason ? <Row danger icon={<CircleAlertIcon size={ICON_SIZE} />}>No strategy can settle it: {paused.reason}</Row> : null}
      {conflicts.length ? (
        <ThreadClaimedFileList inset={false} label="Conflict" marker="dirty" paths={conflicts} totalCount={paused.files.length} />
      ) : null}
    </>
  );
}

function TopCheck({ report }: { report: GitArcHistoryReport }) {
  const top = report.top!;
  if (!top.differing.length) return <Row icon={<CheckIcon className="text-success" size={ICON_SIZE} />}>Top tree identical to the old stack</Row>;
  const explained = top.differing.length - top.unexplained.length;
  return (
    <>
      {explained ? <Row icon={<CheckIcon className="text-success" size={ICON_SIZE} />}>Top tree drops {files(explained)} of dropped proposals</Row> : null}
      {top.unexplained.length ? (
        <>
          <Row danger icon={<XIcon size={ICON_SIZE} />}>Apply refuses: the top tree changed where no dropped proposal explains it</Row>
          <ThreadClaimedFileList inset={false} label="Changed" marker="unclaimed" paths={top.unexplained} tone="danger" />
        </>
      ) : null}
    </>
  );
}

function Layers({ report }: { report: GitArcHistoryReport }) {
  return (
    <Disclosure
      chevronSide="end"
      className="py-0.5"
      contentClassName="pl-6"
      leading={<GitArcStackIcon size={ICON_SIZE} />}
      summary={`${report.layers.length} ${report.layers.length === 1 ? "layer" : "layers"} rebuilt`}
      summaryClassName={ROW_TEXT}
    >
      <ol className="m-0 list-none space-y-1 p-0 py-1 text-[0.86em]">
        {report.layers.map((layer, index) => (
          <li key={index}>
            <div className="font-medium text-text">{layer.title}</div>
            <ul className="m-0 list-none space-y-0.5 p-0 pl-3 text-fg/muted">
              {layer.proposals.map(proposal => (
                <li key={proposal.number}>
                  <div className="flex min-w-0 items-baseline gap-2">
                    <span className="min-w-0 truncate">{proposal.number}. {proposal.title}{proposal.pinned ? " (pinned)" : ""}</span>
                    <span className="shrink-0">{files(proposal.files)}</span>
                    <ThreadFileChangeTotals additions={proposal.additions} deletions={proposal.deletions} />
                  </div>
                  {proposal.notes.map((note, noteIndex) => <div className="truncate pl-3 text-[0.94em]" key={noteIndex}>{note}</div>)}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

function Finished({ preview, report }: { preview: boolean; report: GitArcHistoryReport }) {
  return (
    <>
      {report.top ? <TopCheck report={report} /> : null}
      {report.refusals.map((refusal, index) => (
        <Row danger icon={<XIcon size={ICON_SIZE} />} key={index}>Apply refuses: {refusal}</Row>
      ))}
      {!preview && report.unplaced.length ? <Row icon={<GitArcStackIcon size={ICON_SIZE} />}>&ldquo;rest&rdquo; collects {report.unplaced.length} unplaced proposals</Row> : null}
      {!preview && report.layers.length ? <Layers report={report} /> : null}
    </>
  );
}

function Applied({ report }: { report: GitArcHistoryReport }) {
  return (
    <>
      {report.movedThreads.length ? (
        <Row icon={<SquareArrowRightEnterIcon size={ICON_SIZE} />}>
          {report.movedThreads.length} {report.movedThreads.length === 1 ? "thread" : "threads"} {report.phase === "undone" ? "moved back" : "moved onto the new stack"}
        </Row>
      ) : null}
      {report.releasedClaims.length ? (
        <ThreadClaimedFileList inset={false} label="Back in claims" marker="claimed" paths={report.releasedClaims} />
      ) : null}
      {report.phase === "applied" ? (
        <Row icon={report.undoable ? <CheckIcon size={ICON_SIZE} /> : <GitArcClaimIcon size={ICON_SIZE} />}>
          {report.undoable ? "Undo stays available until anything builds on the new stack" : "This apply cannot be undone"}
        </Row>
      ) : null}
    </>
  );
}

export default function ThreadGitArcHistoryReport({ preview = false, report }: {
  /** A closed card's preview: only what decides the next step. */
  preview?: boolean;
  report: GitArcHistoryReport;
}) {
  const body = report.paused && (report.phase === "paused" || report.phase === "held") ? <Paused preview={preview} report={report} />
    : report.phase === "finished" ? <Finished preview={preview} report={report} />
      : report.phase === "applied" || report.phase === "undone" ? <Applied report={report} />
        : null;
  return body ? <div className="space-y-0.5 py-1.5" data-thread-git-arc-history={report.phase}>{body}</div> : null;
}
