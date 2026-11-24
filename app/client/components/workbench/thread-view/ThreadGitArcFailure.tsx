/*
 * Exports:
 * - default ThreadGitArcFailure: render integrated typed or generic Git arc failures with recovery, live conflict threads, and bounded structured facts.
 */
"use client";

import { useContext } from "react";

import { describeGitArcFailure, type GitArcFailure } from "workbench-shared/workbench/git/git-arc-failures";
import AlertBubble from "../AlertBubble";
import ContextualProjectProvider from "../ContextualProjectProvider";
import { useProject } from "../use-projects";
import ProjectFileLinkList from "../ProjectFileLinkList";
import { GitArcConflictIcon } from "./GitArcIcon";
import WorkbenchThreadReferenceList from "../WorkbenchThreadReferenceList";
import ThreadInlineCode from "./ThreadInlineCode";
import ThreadGitArcCommitList from "./ThreadGitArcCommitList";
import ThreadGitArcPresentationContext from "./ThreadGitArcPresentationContext";
import { useThread } from "../use-thread";
import WorkbenchClientContext from "../workbench-client-context";

function identityKey(threadId: string) {
  return threadId.toLowerCase();
}

type GitArcConflict = Extract<GitArcFailure, { code: "siblingClaimCollision" }>["conflicts"][number];

function MissingConflictOwners({ owners }: { owners: readonly GitArcConflict["owner"][] }) {
  return owners.length ? (
    <ul className="m-0 flex flex-col gap-1 py-1 text-[0.9em]">
      {owners.map((owner) => (
        <li className="min-w-0" key={identityKey(owner.threadId)}>
          <span className="font-medium text-text">{owner.title || owner.intentName}</span>
          <span className="ml-2 text-fg/muted">{owner.lifecycle}</span>
          <span className="ml-2 font-mono text-fg/muted">{owner.checkpointCommit.slice(0, 8)}</span>
        </li>
      ))}
    </ul>
  ) : null;
}

function LiveConflictOwners({
  conflicts,
  threadId,
}: {
  conflicts: readonly GitArcConflict[];
  threadId: string;
}) {
  const { entries, logicalProjectId, ownerProjectId } = useThread.collisions(
    threadId,
    conflicts.map(({ owner }) => owner),
  );
  const liveKeys = new Set(entries.map((entry) => identityKey(entry.threadId)));
  const missingOwners = conflicts.map(({ owner }) => owner)
    .filter((owner) => !liveKeys.has(identityKey(owner.threadId)));
  return (
    <>
      {entries.length && ownerProjectId ? (
        <WorkbenchThreadReferenceList
          references={entries.map((entry) => ({
            entry, threadId: entry.threadId, paths: [], projectId: ownerProjectId,
            logicalProjectId, title: entry.title,
          }))}
        />
      ) : null}
      <MissingConflictOwners owners={missingOwners} />
    </>
  );
}

export default function ThreadGitArcFailure({
  failure,
}: {
  failure: GitArcFailure;
}) {
  const presentationContext = useContext(ThreadGitArcPresentationContext);
  // Live conflict owners lease thread rows and link to them, which needs a mounted client (not the render lab).
  const hasClient = useContext(WorkbenchClientContext) !== null;
  const resolvedProjectId = useProject.contextual()?.id ?? presentationContext?.projectId ?? null;
  const presentation = describeGitArcFailure(failure);
  const conflicts = failure.code === "siblingClaimCollision" || failure.code === "planDrift" ? failure.conflicts : [];
  const rejection = failure.code === "rejection" ? failure.rejection : null;
  const rejectedPaths = rejection && "paths" in rejection ? rejection.paths
    : rejection && "path" in rejection ? [rejection.path] : [];
  const rejectedProjects = rejection && "rootIds" in rejection ? rejection.rootIds
    : rejection && "rootId" in rejection ? [rejection.rootId] : [];
  const hasIntersectionFacts = Boolean(
    (failure.code === "planDrift" && failure.commits.length)
    || conflicts.length,
  );
  const hasOutsideFacts = Boolean(
    failure.code === "acceptedProposals"
    || rejectedPaths.length
    || rejectedProjects.length
    || failure.workspace
    || (rejection && ("proposalId" in rejection || "refs" in rejection)),
  );

  const message = failure.code === "missingArcRef"
    ? <>There is no git arc by the <ThreadInlineCode>{failure.ref}</ThreadInlineCode> ref.</>
    : failure.code === "proposalAlreadyCommitted"
      ? <>Commit <span className="font-medium">{failure.proposalTitle}</span> already exists at <ThreadInlineCode>{failure.commitSha.slice(0, 8)}</ThreadInlineCode>.</>
    : presentation.message;

  const intersections = hasIntersectionFacts ? (
    <div className="min-w-0" data-thread-git-arc-failure-intersections="inside-panel">
      {failure.code === "planDrift" && failure.commits.length ? (
        <ContextualProjectProvider id={resolvedProjectId}><ThreadGitArcCommitList commits={failure.commits} /></ContextualProjectProvider>
      ) : null}
      {conflicts.length && presentationContext?.threadId && hasClient ? (
        <LiveConflictOwners conflicts={conflicts} threadId={presentationContext.threadId} />
      ) : <MissingConflictOwners owners={conflicts.map(({ owner }) => owner)} />}
    </div>
  ) : null;

  return (
    <section
      className="mt-1.5"
      data-thread-git-arc-failure={failure.code}
    >
      <AlertBubble level="error" icon={<GitArcConflictIcon size={16} />} title={message} detail={presentation.userHint}>
        {intersections}
      </AlertBubble>
      {hasOutsideFacts ? (
        <div className="mt-1 text-text" data-thread-git-arc-failure-facts="true">
          {rejectedPaths.length ? (
            <ContextualProjectProvider id={resolvedProjectId}><ProjectFileLinkList paths={rejectedPaths} /></ContextualProjectProvider>
          ) : null}
          {rejectedProjects.length ? <p className="m-0 text-fg/muted">Projects: {rejectedProjects.join(", ")}</p> : null}
          {rejection && "proposalId" in rejection ? (
            <p className="m-0 text-fg/muted">
              Proposal {"title" in rejection && rejection.title
                ? <b className="font-medium text-text">{rejection.title}</b>
                : <ThreadInlineCode>{rejection.proposalId}</ThreadInlineCode>}
            </p>
          ) : null}
          {rejection && "refs" in rejection ? <p className="m-0 text-fg/muted">Published on {rejection.refs.join(", ")}</p> : null}
          {failure.workspace ? (
            <div className="text-fg/muted">
              <p className="m-0">Failed in {failure.workspace.failedRootIds.join(", ")}.</p>
              {failure.workspace.stage === "preflight"
                ? <p className="m-0">No projects were changed.</p>
                : failure.workspace.completedRootIds.length
                  ? <p className="m-0">Completed in {failure.workspace.completedRootIds.join(", ")}.</p>
                  : null}
            </div>
          ) : null}
          {failure.code === "acceptedProposals" ? (
            <ul className="m-0 flex flex-col gap-1 py-1 text-[0.9em]" data-thread-git-arc-accepted-proposals="true">
              {failure.proposals.map(({ commitSha, proposalId, title }) => (
                <li className="flex min-w-0 flex-wrap items-baseline gap-x-2" key={proposalId}>
                  <span className="font-medium text-text">{title || "Accepted commit"}</span>
                  <ThreadInlineCode>{commitSha.slice(0, 8)}</ThreadInlineCode>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
