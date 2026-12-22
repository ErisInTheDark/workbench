/*
 * Exports:
 * - default WorkbenchProjectIconStrip: a row of project icons that ease in and out; past its limit the last slot counts the rest.
 */
"use client";

import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "workbench-shared/types";
import { swapMotionClassName } from "../../tailwind/enter-motion-classes";
import WorkbenchProjectIcon from "./WorkbenchProjectIcon";

export default function WorkbenchProjectIconStrip({ limit, projects, variant = "card" }: {
  limit: number;
  projects: readonly (WorkbenchProjectOption | WorkbenchLogicalProject)[];
  variant?: "card" | "thread";
}) {
  const overflow = projects.length > limit;
  const shown = overflow ? projects.slice(0, limit - 1) : projects;
  const size = variant === "thread" ? "size-4 text-[0.52rem]" : "size-5 text-[0.6rem]";
  return (
    <span className={`flex shrink-0 items-center ${variant === "thread" ? "gap-1" : "gap-1.5"}`}>
      {shown.map(project => (
        <span className={`inline-flex ${swapMotionClassName}`} key={project.id}><WorkbenchProjectIcon project={project} variant={variant} /></span>
      ))}
      {overflow ? (
        <span className={`
          inline-flex ${size} shrink-0 items-center justify-center rounded-[0.3rem] border border-fg/10
          font-semibold leading-none text-fg/muted ${swapMotionClassName}
        `} key={projects.length}>
          +{projects.length - shown.length}
        </span>
      ) : null}
    </span>
  );
}
