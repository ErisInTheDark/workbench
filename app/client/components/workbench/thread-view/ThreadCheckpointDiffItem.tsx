/*
 * Exports:
 * - default ThreadCheckpointDiffItem: render inline checkpoint diffs or full-diff artifacts.
 */
"use client";

import { useEffect, useMemo, useState } from "react";

import type { FileUpdateChange } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  createGitArcOperationRejected,
  GitArcFailureException,
  type GitArcFailure,
} from "workbench-shared/workbench/git/git-arc-failures";
import {
  parseGitCheckpointDiffArtifactId,
  parseGitCheckpointDiffOutput,
} from "../../../workbench/thread/thread-command-matchers";
import { ThreadFileChangeList } from "./ThreadFileChangeItem";
import ThreadGitArcFailure from "./ThreadGitArcFailure";
import { useWorkbenchDaemonClient } from "../WorkbenchWorkspaceContext";

type CheckpointDiffState =
  | { failure: GitArcFailure; status: "error" }
  | { changes: FileUpdateChange[]; status: "loaded" }
  | { status: "loading" }
  | { status: "idle" };

export default function ThreadCheckpointDiffItem({
  cwd,
  output,
  sourceItemId,
  threadId,
}: {
  cwd: string;
  output: string;
  sourceItemId: string;
  threadId: string;
}) {
  const daemon = useWorkbenchDaemonClient();
  const legacyChanges = useMemo(() => parseGitCheckpointDiffOutput(output), [output]);
  const diffArtifactId = useMemo(() => parseGitCheckpointDiffArtifactId(output), [output]);
  const [state, setState] = useState<CheckpointDiffState>({ status: "idle" });

  useEffect(() => {
    if (legacyChanges.length || !diffArtifactId) {
      setState({ status: "idle" });
      return;
    }

    const abortController = new AbortController();
    setState({ status: "loading" });
    void daemon.git.arc.diffArtifact({ cwd, diffArtifactId, threadId }).then((text) => {
      if (!abortController.signal.aborted) {
        setState({
          changes: parseGitCheckpointDiffOutput(text),
          status: "loaded",
        });
      }
    }).catch((error) => {
      if (abortController.signal.aborted) {
        return;
      }

      setState({
        failure: error instanceof GitArcFailureException
          ? error.failure
          : createGitArcOperationRejected("readDiffArtifact", error instanceof Error ? error.message : "Unable to load checkpoint diff artifact."),
        status: "error",
      });
    });

    return () => abortController.abort();
  }, [cwd, daemon, diffArtifactId, legacyChanges.length, threadId]);

  if (legacyChanges.length) {
    return (
      <ThreadFileChangeList
        changes={legacyChanges.map((change, sourceChangeIndex) => ({
          change,
          sourceChangeIndex,
          sourceItemId,
        }))}
      />
    );
  }

  if (state.status === "loaded") {
    return (
      <ThreadFileChangeList
        changes={state.changes.map((change, sourceChangeIndex) => ({
          change,
          sourceChangeIndex,
          sourceItemId,
        }))}
      />
    );
  }

  if (state.status === "error") {
    return (
      <ThreadGitArcFailure failure={state.failure} />
    );
  }

  if (diffArtifactId) {
    return (
      <p className="m-0 py-2 text-[0.92em] leading-[1.6] text-fg/muted">
        Loading checkpoint diff...
      </p>
    );
  }

  return (
    <ThreadFileChangeList changes={[]} />
  );
}
