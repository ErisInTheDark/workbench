/*
 * Exports:
 * - default ThreadGitArcReadDetails: what an opened `held`, `check` or `tree` card found: a claim check's denial, then its
 *   path lists. Mounts only when the card opens, which loads a deferred output body.
 */
"use client";

import type { GitArcCommandAction } from "../../../workbench/thread/thread-command-matchers";
import { useTranscript } from "../use-transcript";
import ThreadClaimedFileList from "./ThreadClaimedFileList";
import ThreadDeferredBodyAlert from "./ThreadDeferredBodyAlert";
import { parseGitArcToolRead, presentGitArcToolRead, type ThreadGitArcReadSource } from "./thread-git-arc-reads";

export default function ThreadGitArcReadDetails({ action, source, threadName }: {
  action: GitArcCommandAction;
  source: ThreadGitArcReadSource;
  threadName: (threadId: string) => string;
}) {
  const body = useTranscript.item(source.item);
  const read = body.status === "ready" ? parseGitArcToolRead(action, source.output(body.item)) : null;
  const presented = read ? presentGitArcToolRead(read, threadName) : null;
  return (
    <div data-thread-git-arc-read={action}>
      {body.status === "loading" ? <p className="px-2 py-1 text-[0.78em] text-fg/muted">Loading output…</p> : null}
      {presented?.notice ? <p className="px-2 py-1 text-[0.78em] text-fg/muted">{presented.notice}</p> : null}
      {presented?.pathGroups.map(group => (
        <ThreadClaimedFileList inset={false} key={group.key} label={group.label} marker={group.marker} paths={[...group.paths]} />
      ))}
      <ThreadDeferredBodyAlert body={body} noun="Output" />
    </div>
  );
}
