/*
 * Exports:
 * - default IconButton: circular or multi-glyph pill action or link (an in-app route renders without `href` on touch) with
 *   shared border, focus, pressed and invalid styling, and an optional hold-to-confirm ring (a corner diamond when it
 *   confirms on a modifier click).
 * - iconButtonClassName: the same look for controls that render their own trigger element.
 */
"use client";

import type { ComponentPropsWithRef, ReactNode } from "react";
import WorkbenchSpinningBorder from "../workbench/WorkbenchSpinningBorder";
import HoldConfirmationRing from "./HoldConfirmationRing";
import HoldConfirmModifierMarker from "./HoldConfirmModifierMarker";
import { tooltip as tooltipFor, type TooltipOptions } from "./tooltip-attributes";
import useHoldToConfirm, { useHoldFill } from "./use-hold-to-confirm";
import useRouteLink from "../../workbench/navigation/use-route-link";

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
  /** Buttons only: clicks run once a press is held this long, shown by a ring filling round its edge. */
  holdToConfirmMs?: number;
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
  holdToConfirmMs, className = "", children, ...props
}: IconButtonProps) {
  const hold = useHoldToConfirm(props.as === "a" ? null : holdToConfirmMs, Boolean(props.as !== "a" && props.disabled));
  const fill = useHoldFill(hold.holding !== null);
  const routeLink = useRouteLink(props.as === "a" ? props.href : undefined, { role: props.role, tabIndex: props.tabIndex });
  // ChoicePill's negative choice: the bordered danger look; bare buttons keep only the red icon.
  const dangerClasses = tone === "danger" && display !== "bare" ? `
    [&:not(:disabled)]:hover:(!border-danger/50 !bg-danger/15 !text-danger)
    data-[holding=true]:(!border-danger/50 !bg-danger/15)
  ` : "";
  const holdClasses = hold.enabled
    ? `
      relative isolate touch-none select-none touch-callout-none
      ${tone === "danger" ? "[--hold-ring-color:var(--danger)] data-[holding=true]:text-danger" : "[--hold-ring-color:var(--text)] data-[holding=true]:text-text"}
      hold-filled:(duration-200 ease-hold [&>svg]:![color:var(--app-bg-solid)])
    `
    : "";
  const classes = `${iconButtonClassName({ shape, size, tone, display, pendingHalo })} ${dangerClasses} ${holdClasses} ${hold.marker ? "group/hold" : ""} ${className}`;
  const content = <>
    {pendingHalo ? <WorkbenchSpinningBorder radius="50cqb" /> : null}
    {hold.enabled ? <HoldConfirmationRing fill={fill} holding={hold.holding !== null} progress={hold.ringProps} /> : null}
    {hold.marker ? <span className="pointer-events-none absolute left-0 top-0 z-10 !h-auto !min-w-0 inline-flex">
      <HoldConfirmModifierMarker nudges={hold.nudges} pointed />
    </span> : null}
    {children}
  </>;
  if (props.as === "a") {
    const { as: _as, ref, href: _href, ...linkProps } = props;
    return <a {...linkProps} {...routeLink} {...tooltipFor(tooltip, { ...tooltipOptions, ref })} aria-label={label} className={classes}>{content}</a>;
  }
  const { as: _as, ref, type = "button", onBlur, onClick, onKeyDown, onKeyUp, onPointerCancel, onPointerDown, onPointerUp, ...buttonProps } = props;
  const { ref: holdRef, ...holdHandlers } = hold.buttonProps({ onBlur, onClick, onKeyDown, onKeyUp, onPointerCancel, onPointerDown, onPointerUp });
  const bothRefs = (element: HTMLButtonElement | null) => {
    holdRef.current = element;
    if (typeof ref === "function") ref(element);
    else if (ref) ref.current = element;
  };
  return <button
    {...buttonProps}
    {...holdHandlers}
    {...tooltipFor(tooltip, { ...tooltipOptions, ref: bothRefs })}
    data-holding={hold.holding ? "true" : undefined}
    data-hold-filled={hold.enabled && fill.filled ? "true" : undefined}
    type={type}
    aria-label={label}
    className={classes}
  >{content}</button>;
}
