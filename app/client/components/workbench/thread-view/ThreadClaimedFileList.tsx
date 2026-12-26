/*
 * Exports:
 * - default ThreadClaimedFileList: render static Git arc path rows with optional failure tone, full-path labels, change totals and an
 *   unlisted-path count; long lists mount their rows in chunks as they near the view.
 * - ThreadClaimMarker/ThreadClaimMarkerIcon: select the semantic glyph for a claim-state row.
 */
import {
  isProjectDirectoryPath,
  projectFilePathLabelClassName,
  projectFilePathPillClassName,
} from "../../../workbench/project/project-file-path";
import MountWhenNear from "../../ui/MountWhenNear";
import ProjectFilePath from "../ProjectFilePath";
import { useProject } from "../use-projects";
import {
  GitArcClaimIcon,
  GitArcCleanClaimIcon,
  GitArcDirtyClaimIcon,
  GitArcPlanClaimIcon,
  GitArcUnclaimIcon,
} from "./GitArcIcon";
import { ThreadFileChangeTotals } from "./ThreadFileChangeItem";
import ThreadSummaryText from "./ThreadSummaryText";

/**
 * Arcs can claim hundreds of paths, and each row mounts a live file link; rows past the first chunk mount as they near
 * the view, held meanwhile by rows of the same boxes without the links.
 */
const ROWS_PER_CHUNK = 24;
const PATH_CLASS_NAME = "min-w-0 max-w-full shrink align-baseline text-[0.9em]";

export type ThreadClaimMarker ="claimed" | "clean" | "dirty" | "planned" | "unclaimed";

export function ThreadClaimMarkerIcon({ marker }: { marker: ThreadClaimMarker }) {
  if (marker === "clean") return <GitArcCleanClaimIcon size={20} />;
  if (marker === "dirty") return <GitArcDirtyClaimIcon size={20} />;
  if (marker === "planned") return <GitArcPlanClaimIcon size={20} />;
  if (marker === "unclaimed") return <GitArcUnclaimIcon size={20} />;
  return <GitArcClaimIcon size={20} />;
}

export default function ThreadClaimedFileList({
  fullPaths = false,
  inset = true,
  label = "Claimed",
  marker = "claimed",
  pathTotals,
  paths,
  tone = "default",
  totalCount = paths.length,
}: {
  /** Label rows with the whole path instead of its shortest unambiguous suffix. */
  fullPaths?: boolean;
  inset?: boolean;
  label?: string;
  marker?: ThreadClaimMarker;
  pathTotals?: ReadonlyMap<string, { additions: number; deletions: number }>;
  paths: readonly string[];
  tone?: "danger" | "default";
  /** Exact total when `paths` lists only some of them. */
  totalCount?: number;
}) {
  const project = useProject.contextual();
  if (!paths.length) return null;
  const remainingCount = totalCount - paths.length;
  const rowClassName = `flex min-w-0 items-baseline gap-1 py-0.5 text-[0.86em] leading-[1.5] ${inset ? "pl-6" : ""} ${tone === "danger" ? "text-danger" : "text-fg/muted"}`;
  const row = (filePath: string, placeholder: boolean) => {
    const displayPath = project ? project.displayPath(filePath) : filePath;
    const totals = pathTotals?.get(filePath);
    return (
      <div className={rowClassName} data-thread-git-arc-path-tone={placeholder ? undefined : tone} key={filePath}>
        <span className="-mt-0.5 inline-flex shrink-0 self-center" aria-hidden="true">
          <ThreadClaimMarkerIcon marker={marker} />
        </span>
        <ThreadSummaryText text={label} />
        {placeholder ? (
          <span className={`${projectFilePathPillClassName} ${PATH_CLASS_NAME}`}><span className={projectFilePathLabelClassName}>{displayPath}</span></span>
        ) : (
          <ProjectFilePath className={PATH_CLASS_NAME} path={displayPath}
            targetType={isProjectDirectoryPath(displayPath, project?.filePaths ?? []) ? "directory" : "file"}
            {...fullPaths ? { label: displayPath } : {}} />
        )}
        {totals ? <ThreadFileChangeTotals additions={totals.additions} deletions={totals.deletions} /> : null}
      </div>
    );
  };
  return (
    <div className="space-y-1 py-2">
      {Array.from({ length: Math.ceil(paths.length / ROWS_PER_CHUNK) }, (_, index) => {
        const chunk = paths.slice(index * ROWS_PER_CHUNK, (index + 1) * ROWS_PER_CHUNK);
        return (
          <MountWhenNear
            eager={index === 0}
            key={chunk[0]}
            placeholder={<div className="invisible space-y-1" aria-hidden="true">{chunk.map(filePath => row(filePath, true))}</div>}
          >
            <div className="space-y-1">{chunk.map(filePath => row(filePath, false))}</div>
          </MountWhenNear>
        );
      })}
      {remainingCount > 0 ? (
        <div className={`text-[0.78em] leading-[1.6] text-fg/muted ${inset ? "pl-6" : ""}`}>...and {remainingCount} more</div>
      ) : null}
    </div>
  );
}
