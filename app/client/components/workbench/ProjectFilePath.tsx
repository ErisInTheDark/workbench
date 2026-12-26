/*
 * Exports:
 * - default ProjectFilePath: render a project-relative file path pill, file link (files opening inside Workbench) or
 *   file-open button, disambiguated and opened through the contextual project unless given its own paths or project. A click
 *   opens a Workbench file in the shown view's dock, a middle click as a main tab; an existing file drags into a dock.
 */
"use client";

import type { MouseEvent, ReactNode } from "react";
import { useFile } from "../../workbench/file/use-file";
import { WORKBENCH_DOCK_DROP_TARGET_ID } from "../../workbench/layout/workbench-drag";
import Draggable, { type DraggableSourceProps } from "./drag/Draggable";
import { isPlainLinkClick } from "../../workbench/navigation/browser-navigation";
import RouteLink from "../ui/RouteLink";
import { tooltip } from "../ui/tooltip-attributes";

import {
  projectFilePathInteractiveClassName,
  projectFilePathLabelClassName,
  projectFilePathLocationClassName,
  projectFilePathMissingClassName,
  projectFilePathPillClassName,
  projectFilePathStaticClassName,
  type ProjectFilePathDisplayOptions,
} from "../../workbench/project/project-file-path";
import { useProject } from "./use-projects";

function joinClasses (...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

type ProjectFilePathProps = ProjectFilePathDisplayOptions & {
  absolutePath?: string | null;
  className?: string;
  exists?: boolean;
  interactive?: boolean;
  /** Off when an enclosing tooltip already describes the path. */
  pathTooltip?: boolean;
  openPath?: string | null;
  path: string;
  projectId?: string | null;
  targetType?: "directory" | "file";
};

export default function ProjectFilePath ({
  absolutePath = null,
  className,
  columnNumber,
  disambiguationIndex,
  disambiguationKey,
  disambiguationPaths,
  exists = true,
  interactive = false,
  label,
  lineNumber,
  pathTooltip = true,
  openPath = null,
  path,
  projectId: givenProjectId,
  targetType = "file",
}: ProjectFilePathProps) {
  const project = useProject.contextual();
  const projectId = givenProjectId === undefined ? project?.id ?? null : givenProjectId;
  // Given paths are their own list; otherwise the contextual project's indexed file list disambiguates.
  const inherits = disambiguationIndex === undefined && disambiguationPaths === undefined;
  const { display, href, isFileControl, open, route } = useFile({
    absolutePath,
    columnNumber,
    displayOptions: {
      columnNumber,
      disambiguationIndex: inherits ? project?.pathDisambiguation?.index ?? null : disambiguationIndex,
      disambiguationKey: disambiguationKey ?? (inherits ? project?.pathDisambiguation?.key : undefined),
      disambiguationPaths: inherits ? project?.filePaths : disambiguationPaths,
      label,
      lineNumber,
      targetType,
    },
    lineNumber,
    openPath,
    path,
    projectId,
    targetType,
  });
  const hover = tooltip(pathTooltip ? display.title : undefined);
  const content = (
    <>
      {display.rootPrefix ? (
        <span className={projectFilePathLocationClassName}>{display.rootPrefix}</span>
      ) : null}
      <span className={projectFilePathLabelClassName}>{display.label}</span>
      {display.locationSuffix ? (
        <span className={projectFilePathLocationClassName}>{display.locationSuffix}</span>
      ) : null}
    </>
  );

  const controlClassName = joinClasses(
    projectFilePathPillClassName,
    !exists && projectFilePathMissingClassName,
    exists && targetType === "directory" && projectFilePathStaticClassName,
    exists && (interactive || isFileControl) && projectFilePathInteractiveClassName,
    className,
  );

  // An existing file drags into a view's dock, opening there as a tab.
  const draggable = (render: (source: DraggableSourceProps | Record<string, never>) => ReactNode) => exists && route ? (
    <Draggable dropTargetIds={[WORKBENCH_DOCK_DROP_TARGET_ID]} label={display.label} payload={{ route, type: "view" }}>
      {render}
    </Draggable>
  ) : render({});
  // A middle click opens the file as the main pane's own tab instead of in the dock.
  const mainOnMiddleClick = {
    onAuxClick: (event: MouseEvent) => { if (event.button === 1) { event.preventDefault(); event.stopPropagation(); open("main"); } },
    onMouseDown: (event: MouseEvent) => { if (event.button === 1) event.preventDefault(); },
  };

  if (exists && isFileControl) {
    const fileData = {
      "data-project-file-column-number": columnNumber ?? undefined,
      "data-project-file-line-number": lineNumber ?? undefined,
      "data-project-file-project-id": projectId ?? undefined,
      "data-project-file-absolute-path": absolutePath ?? undefined,
      "data-project-file-relative-path": openPath ?? path,
      "data-thread-summary-action": "true",
    };
    // A file opening inside Workbench is a link, so modified clicks still open it in a new browser tab.
    if (href) {
      return draggable(source => (
        <RouteLink
          className={controlClassName}
          draggable={false}
          href={href}
          {...fileData}
          {...source}
          {...mainOnMiddleClick}
          onClick={(event) => {
            event.stopPropagation();
            if (!isPlainLinkClick(event)) return;
            event.preventDefault();
            open();
          }}
          {...hover}
        >
          {content}
        </RouteLink>
      ));
    }
    return draggable(source => (
      <button
        type="button"
        className={joinClasses(controlClassName, "border-0 text-left")}
        {...fileData}
        {...source}
        {...mainOnMiddleClick}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          open();
        }}
        {...hover}
      >
        {content}
      </button>
    ));
  }

  return draggable(source => (
    <span
      {...source}
      className={joinClasses(
        projectFilePathPillClassName,
        !exists && projectFilePathMissingClassName,
        exists && targetType === "directory" && projectFilePathStaticClassName,
        exists && interactive && projectFilePathInteractiveClassName,
        className,
      )}
      data-project-file-missing-path={exists ? undefined : "true"}
      data-project-folder-path={exists && targetType === "directory" ? "true" : undefined}
      {...hover}
    >
      {content}
    </span>
  ));
}
