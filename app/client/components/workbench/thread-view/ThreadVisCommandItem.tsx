/*
 * Exports:
 * - default ThreadVisCommandItem: a vis call as one step line: a start or end opens into the document snapshotted at that
 *   moment, a state read or browser snapshot into what the agent read, a screenshot into every image the agent saw (its
 *   delivery is transcript-hidden, so this is its only place), and an MCP matcher test into its report and component image.
 * - ThreadVisSnapshotRow: the completed start or end step, a link opening the vis in the dock (in another thread's
 *   transcript, over its snapshot), shared with the user's card-end item.
 * - ThreadVisSnapshot: a session's stored start or end document, loaded when mounted; an ended vis's dock tab shows it too.
 */
"use client";

import { useContext, useMemo, type ReactNode } from "react";
import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import { parseVisScreenshotImages, parseVisSessionResult } from "workbench-shared/workbench/vis/vis-contract";
import type { WorkbenchVisOperation } from "../../../workbench/thread/thread-command-matchers";
import useWorkspaceObservation from "../../../workbench/app/use-workspace-observation";
import useOpenInDock from "../../../workbench/dock/use-open-in-dock";
import { useWorkbenchNavigationState } from "../../../workbench/navigation/use-workbench-project-navigation";
import {
  projectFilePathInteractiveClassName, projectFilePathLabelClassName, projectFilePathPillClassName,
} from "../../../workbench/project/project-file-path";
import WorkbenchWorkspaceContext from "../WorkbenchWorkspaceContext";
import { WallpaperIcon } from "../workbench-icons";
import ThreadStepRow from "./ThreadStepRow";
import { isFailedStep, stepLabel, stepLabels, type StepLabels, type StepState } from "./thread-step";
import ThreadTranscriptImage from "./ThreadTranscriptImage";
import ThreadVisPage from "./ThreadVisPage";

/** Loads when mounted, so a step's disclosure fetches its document only once opened. */
export function ThreadVisSnapshot({ sessionId, snapshotKind, threadId }: { sessionId: string; snapshotKind: "start" | "end"; threadId: string }) {
  const workspace = useContext(WorkbenchWorkspaceContext);
  const query = useMemo(() => ({
    kind: "visSnapshot" as const, threadId: ThreadReferenceSchema.parse(threadId), sessionId, snapshotKind,
  }), [sessionId, snapshotKind, threadId]);
  const snapshot = useWorkspaceObservation(workspace, query);
  const data = snapshot.value?.data ?? null;
  if (!data) {
    return snapshot.failure
      ? <p className="m-0 text-[0.78em] text-fg/muted">The snapshot is unavailable: {snapshot.failure}</p>
      : <div aria-hidden="true" className="h-48 animate-pulse rounded-[0.65rem] bg-fg/4 motion-reduce:animate-none" />;
  }
  return (
    <div className="space-y-1">
      {data.bytes !== null ? (
        <ThreadVisPage
          bytes={data.bytes}
          path={data.path}
          revision={0}
          sessionId={sessionId}
          threadId={threadId}
          title={`Vis snapshot of ${data.path}`}
          variant={snapshotKind}
        />
      ) : null}
      {data.failure ? <p className="m-0 text-[0.78em] text-fg/muted">{data.failure}</p> : null}
    </div>
  );
}

const LABELS: Record<WorkbenchVisOperation["action"], StepLabels> = {
  start: stepLabels("Starting vis on", "Started vis on", "Failed to start vis on"),
  end: stepLabels("Ending vis on", "Ended vis on", "Failed to end vis on"),
  read: stepLabels("Reading answers from", "Read answers from", "Failed to read answers from"),
  snapshot: stepLabels("Checking vis structure", "Checked vis structure", "Failed to check vis structure"),
  screenshot: stepLabels("Checking vis appearance", "Checked vis appearance", "Failed to check vis appearance"),
  test: stepLabels("Testing", "Tested", "Failed to test"),
  match: stepLabels("Testing MCP matchers for", "Tested MCP matchers for", "Failed to test MCP matchers for"),
};

/** One vis step: the vis glyph (as the status row shows live vis), what happened to which file, then progress. */
function VisStep({ action, children, durationMs, path, renderContent, state }: {
  action: WorkbenchVisOperation["action"];
  children?: ReactNode;
  durationMs: number | null;
  path: string;
  renderContent?: () => ReactNode;
  state: StepState;
}) {
  return (
    <ThreadStepRow
      icon={<WallpaperIcon size={16} />}
      iconClassName={isFailedStep(state) ? "text-danger" : undefined}
      label={stepLabel(LABELS[action], state)}
      progress={{ durationMs, state }}
      renderContent={renderContent}
      subject={<span className="min-w-0 truncate font-mono text-[0.92em] text-text">{path}</span>}
    >
      {children}
    </ThreadStepRow>
  );
}

/**
 * A completed vis start or end. In the shown thread its file is a link opening the vis as a dock tab (live, or as it
 * ended); elsewhere (another thread's transcript in a dock tab) the step opens into the document snapshotted then.
 */
export function ThreadVisSnapshotRow({ durationMs, path, sessionId, snapshotKind, threadId }: {
  durationMs: number | null;
  path: string;
  sessionId: string;
  snapshotKind: "start" | "end";
  threadId: string;
}) {
  const { current } = useWorkbenchNavigationState();
  const openInDock = useOpenInDock();
  if (current.view === "thread" && current.threadTarget?.kind === "provider" && current.threadTarget.threadId === threadId) {
    return (
      <ThreadStepRow
        icon={<WallpaperIcon size={16} />}
        label={stepLabel(LABELS[snapshotKind], "completed")}
        progress={{ durationMs, state: "completed" }}
        subject={(
          <button
            type="button"
            className={`${projectFilePathPillClassName} ${projectFilePathInteractiveClassName} min-w-0 border-0 text-left`}
            onClick={(event) => {
              event.stopPropagation();
              openInDock({ sessionId, path });
            }}
          >
            <span className={projectFilePathLabelClassName}>{path}</span>
          </button>
        )}
      />
    );
  }
  return (
    <VisStep
      action={snapshotKind}
      durationMs={durationMs}
      path={path}
      renderContent={() => <ThreadVisSnapshot sessionId={sessionId} snapshotKind={snapshotKind} threadId={threadId} />}
      state="completed"
    />
  );
}

export default function ThreadVisCommandItem({ durationMs, operation, outcome, output, threadId }: {
  durationMs: number | null;
  operation: WorkbenchVisOperation;
  outcome: "completed" | "failed" | "inProgress";
  /** The call's acknowledgement, which names the session. */
  output: string;
  threadId: string;
}) {
  const result = parseVisSessionResult(output);
  const step = { action: operation.action, durationMs, path: operation.path, state: outcome };
  const screenshots = (operation.action === "screenshot" || operation.action === "test" || operation.action === "match") && outcome === "completed"
    ? parseVisScreenshotImages(output) : [];
  if (operation.action === "match" && outcome === "completed") {
    // A matcher test reports what each skill said, then shows the component it named.
    return <VisStep {...step} renderContent={() => <>
      <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[0.8em] text-fg/muted">{output.replace(/^Image: .*$/mu, "").trim()}</pre>
      {screenshots[0] ? <ThreadTranscriptImage alt={`Component for ${operation.path}`} src={screenshots[0]} /> : null}
    </>} />;
  }
  if (screenshots.length) {
    return <VisStep {...step} renderContent={() => <div className="space-y-2">
      {screenshots.map((src, index) => <ThreadTranscriptImage alt={`Screenshot ${index + 1} of ${operation.path}`} key={src + index} src={src} />)}
    </div>} />;
  }
  if ((operation.action === "read" || operation.action === "snapshot") && outcome === "completed") {
    return <VisStep {...step} renderContent={() => <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[0.8em] text-fg/muted">{output.trim()}</pre>} />;
  }
  if (outcome === "failed") {
    return output.trim()
      ? <VisStep {...step}><p className="m-0 text-[0.86em] text-fg/muted">{output.trim().slice(0, 500)}</p></VisStep>
      : <VisStep {...step} />;
  }
  if (!result || outcome !== "completed") return <VisStep {...step} />;
  return <ThreadVisSnapshotRow durationMs={durationMs} path={operation.path} sessionId={result.sessionId} snapshotKind={result.kind} threadId={threadId} />;
}
