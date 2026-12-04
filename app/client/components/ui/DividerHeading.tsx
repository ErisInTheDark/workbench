/*
 * Exports:
 * - default DividerHeading: a section's name followed by a dividing rule, in the one small-caps look every such heading
 *   shares; the user approved all caps for these headings only.
 */
import type { ReactNode } from "react";

export default function DividerHeading({ children, className = "", leading }: {
  children: ReactNode;
  className?: string;
  /** Sits before the name, such as a fold chevron. */
  leading?: ReactNode;
}) {
  return <div className={`flex items-center gap-2 text-[0.68rem] font-semibold uppercase tracking-widest text-fg/muted ${className}`}>
    {leading}<span>{children}</span><span className="h-px min-w-2 flex-1 bg-fg/12" />
  </div>;
}
