/*
 * Exports:
 * - default DividerHeading: a section's name followed by a dividing rule, in the shared small-caps label look.
 */
import type { ReactNode } from "react";
import { capsLabelClassName } from "./caps-label";

export default function DividerHeading({ children, className = "", leading }: {
  children: ReactNode;
  className?: string;
  /** Sits before the name, such as a fold chevron. */
  leading?: ReactNode;
}) {
  return <div className={`flex items-center gap-2 text-fg/muted ${capsLabelClassName} ${className}`}>
    {leading}<span>{children}</span><span className="h-px min-w-2 flex-1 bg-fg/12" />
  </div>;
}
