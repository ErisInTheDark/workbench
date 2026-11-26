/*
 * Exports:
 * - default IconButton: circular or multi-glyph pill action or link with shared border, focus, pressed and invalid styling.
 * - iconButtonClassName: the same look for controls that render their own trigger element.
 */
"use client";

import type { ComponentPropsWithRef, ReactNode } from "react";
import WorkbenchSpinningBorder from "../workbench/WorkbenchSpinningBorder";
import { tooltip as tooltipFor, type TooltipOptions } from "./tooltip-attributes";

type IconButtonProps = {
  label: string;
  /** Hover content; defaults to the label. Null when an enclosing element's tooltip covers the button. */
  tooltip?: ReactNode;
  tooltipOptions?: TooltipOptions;
  /** A pill holds several glyphs side by side at the circle's height. */
  shape?: "circle" | "pill";
  size?: "compact" | "small" | "medium" | "font";
  tone?: "default" | "danger";
  /** `bare` draws no border or hover fill, for controls whose surroundings show hover and selection. */
  display?: "bordered" | "hover-border" | "bare";
  pendingHalo?: boolean;
} & (
  | (Omit<ComponentPropsWithRef<"button">, "aria-label" | "title"> & { as?: "button" })
  | (Omit<ComponentPropsWithRef<"a">, "aria-label" | "title"> & { as: "a" })
);

type IconButtonLook = Pick<IconButtonProps, "shape" | "size" | "tone" | "display" | "pendingHalo">;

/** The icon button look, for controls that render their own trigger element (such as menu triggers). */
export function iconButtonClassName({
  shape = "circle", size = "medium", tone = "default", display = "bordered", pendingHalo = false,
}: IconButtonLook = {}) {
  const sizeClassName = shape === "pill"
    // Each child gets a circle-sized cell, so glyphs sit as far apart as separate buttons would.
    ? `[&>*]:(flex h-full items-center justify-center) ${size === "font" ? "h-[1.75em] [&>*]:min-w-[1.75em]"
      : size === "compact" ? "h-6 [&>*]:min-w-6" : size === "small" ? "h-8 [&>*]:min-w-8" : "h-9 [&>*]:min-w-9"}`
    : size === "font" ? "size-[1.75em]" : size === "compact" ? "size-6" : size === "small" ? "size-8" : "size-9";
  return `
      inline-flex shrink-0 items-center justify-center rounded-full border bg-transparent text-fg/muted transition enabled:cursor-pointer
      ${pendingHalo ? "relative isolate" : ""}
      ${display === "bare" ? "" : `
        [&:not(:disabled)]:hover:border-[color-mix(in_srgb,var(--text)_18%,transparent)]
        [&:not(:disabled)]:hover:bg-[color-mix(in_srgb,var(--text)_5%,transparent)]
      `}
      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft disabled:cursor-not-allowed disabled:opacity-45
      aria-pressed:text-text data-[thread-codeblock-toggle-state=active]:text-text
      data-[invalid=true]:bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] data-[invalid=true]:text-danger
      data-[invalid=true]:hover:bg-[color-mix(in_srgb,var(--danger)_18%,transparent)] data-[invalid=true]:focus-visible:bg-[color-mix(in_srgb,var(--danger)_18%,transparent)]
      [&[data-invalid=true]_.save-icon-slash]:opacity-100 [&[data-invalid=true]_.save-icon-main]:opacity-45
      ${display === "bordered" ? "border-[color-mix(in_srgb,var(--text)_10%,transparent)]" : "border-transparent"}
      ${sizeClassName}
      ${tone === "danger" ? "[&:not(:disabled)]:hover:text-danger" : "[&:not(:disabled)]:hover:text-text"}
    `;
}

export default function IconButton({
  label, tooltip = label, tooltipOptions, shape = "circle", size = "medium", tone = "default", display = "bordered", pendingHalo = false,
  className = "", children, ...props
}: IconButtonProps) {
  const classes = `${iconButtonClassName({ shape, size, tone, display, pendingHalo })} ${className}`;
  const content = <>{pendingHalo ? <WorkbenchSpinningBorder radius="50cqb" /> : null}{children}</>;
  if (props.as === "a") {
    const { as, ref, ...linkProps } = props;
    return <a {...linkProps} {...tooltipFor(tooltip, { ...tooltipOptions, ref })} aria-label={label} className={classes}>{content}</a>;
  }
  const { as, ref, type = "button", ...buttonProps } = props;
  return <button {...buttonProps} {...tooltipFor(tooltip, { ...tooltipOptions, ref })} type={type} aria-label={label} className={classes}>{content}</button>;
}
