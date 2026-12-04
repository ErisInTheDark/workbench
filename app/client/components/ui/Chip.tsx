/*
 * Exports:
 * - default Chip: a small pill of an optional icon and trimmed text, level with icon-less pills beside it; `plain` drops the pill.
 */
import type { ComponentProps, ComponentType } from "react";
import type { IconProps } from "../workbench/workbench-icons";

/** Icon and letters centre on each other; a fixed height keeps icon-less pills level. */
export default function Chip({ icon: Icon, children, className = "", plain = false, ...props }: ComponentProps<"span"> & {
  icon?: ComponentType<IconProps>;
  /** No pill behind it, for rows that draw no backgrounds. */
  plain?: boolean;
}) {
  return <span
    className={`
      inline-flex h-5 items-center gap-1 text-[0.78rem]
      ${plain ? "text-fg/muted" : "rounded-full bg-fg/6 px-2 text-text"}
      ${className}
    `}
    {...props}
  >
    {Icon ? <Icon className="shrink-0 text-fg/72" size={12} /> : null}<span className="text-trim">{children}</span>
  </span>;
}
