/*
 * Exports:
 * - WorkbenchCrumb: one step of the path to the shown view: its glyph and name.
 * - default WorkbenchBreadcrumbs: the path to the shown view in the shell header's tab slot, steps split by slashes; earlier
 *   steps muted, the shown view last. Too long, it scrolls like the dock's tab row (edge fades over a reserved gutter that
 *   hangs into the header's padding, so the row never moves), kept scrolled to the shown view. With no useful step
 *   before it, only the view's name.
 */
"use client";

import { Fragment, useLayoutEffect, useRef, type ReactNode } from "react";

export interface WorkbenchCrumb {
  key: string;
  icon?: ReactNode;
  label: ReactNode;
}

export default function WorkbenchBreadcrumbs({ crumbs }: { crumbs: readonly WorkbenchCrumb[] }) {
  const scroller = useRef<HTMLElement>(null);
  const shown = crumbs.map(crumb => crumb.key).join("/");
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const reveal = () => { element.scrollLeft = element.scrollWidth; };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown]);
  return (
    <nav
      aria-label="Location"
      className="scrollbar-hover-reveal scroll-edge-fade-x-gutter -mb-(--scroll-fade-gutter) min-w-0 flex-1 text-[0.88rem] leading-6"
      ref={scroller}
    >
      <div className="flex h-9 w-max items-center gap-2">
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          return (
            <Fragment key={crumb.key}>
              {index ? <span aria-hidden="true" className="text-fg/muted">/</span> : null}
              <span className={`flex items-center gap-1.5 whitespace-nowrap ${last ? "font-medium text-text" : "text-fg/muted"}`}>
                {crumb.icon ? <span className="inline-flex">{crumb.icon}</span> : null}
                {crumb.label}
              </span>
            </Fragment>
          );
        })}
      </div>
    </nav>
  );
}
