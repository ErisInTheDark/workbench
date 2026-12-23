/*
 * Exports:
 * - isTooltipPointerSupported: identify pointer input that can intentionally activate a hover tooltip. Keywords: tooltip, pointer, mouse, touch.
 * - TooltipPlacement: which side of its trigger a tooltip prefers to open on.
 * - getTooltipPosition: place a tooltip beside (right), over (covering it, sharing its right edge), above (top, or top-start
 *   sharing its left edge) or below (bottom) its trigger, flipping
 *   vertically when the preferred side lacks room, clamped inside viewport gutters.
 * - isPointWithinTooltipArea: test trigger and optional interactive-surface pointer proximity. Keywords: tooltip, hover, proximity, interaction.
 */

const TOOLTIP_ANCHOR_GAP_PX = 8;
const TOOLTIP_VIEWPORT_GUTTER_PX = 12;

type TooltipRect = Pick<DOMRect, "bottom" | "height" | "left" | "right" | "top" | "width">;

export function isTooltipPointerSupported(pointerType: string) {
  return pointerType === "mouse";
}

function pointWithinExpandedRect(x: number, y: number, rect: TooltipRect, distance: number) {
  return x >= rect.left - distance
    && x <= rect.right + distance
    && y >= rect.top - distance
    && y <= rect.bottom + distance;
}

export function isPointWithinTooltipArea(
  x: number,
  y: number,
  triggerRect: TooltipRect,
  tooltipRect: TooltipRect | null,
  hoverDistancePx: number,
  interactive: boolean,
) {
  return pointWithinExpandedRect(x, y, triggerRect, hoverDistancePx)
    || Boolean(interactive && tooltipRect && pointWithinExpandedRect(x, y, tooltipRect, hoverDistancePx));
}

/** `top-start` opens above like `top`, sharing the trigger's left edge instead of centring on it. */
export type TooltipPlacement = "right" | "over" | "top" | "top-start" | "bottom";

export function getTooltipPosition({
  anchorGapPx = TOOLTIP_ANCHOR_GAP_PX,
  placement = "right",
  tooltipHeight,
  tooltipWidth = 0,
  triggerRect,
  viewportGutterPx = TOOLTIP_VIEWPORT_GUTTER_PX,
  viewportHeight,
  viewportWidth,
}: {
  anchorGapPx?: number;
  placement?: TooltipPlacement;
  tooltipHeight: number;
  /** Vertical placements centre on the measured width; over ends at the trigger's right edge with it. */
  tooltipWidth?: number;
  triggerRect: TooltipRect;
  viewportGutterPx?: number;
  viewportHeight: number;
  viewportWidth: number;
}) {
  if (placement === "top" || placement === "top-start" || placement === "bottom") {
    const width = Math.max(tooltipWidth, 0);
    const above = Math.max(0, triggerRect.top - anchorGapPx - viewportGutterPx);
    const below = Math.max(0, viewportHeight - triggerRect.bottom - anchorGapPx - viewportGutterPx);
    const opensAbove = placement === "bottom"
      ? tooltipHeight > below && above > below
      : tooltipHeight <= above || above >= below;
    const maxHeight = opensAbove ? above : below;
    const preferred = placement === "top-start" ? triggerRect.left : triggerRect.left + (triggerRect.width - width) / 2;
    return {
      left: Math.max(viewportGutterPx, Math.min(preferred, viewportWidth - width - viewportGutterPx)),
      maxHeight,
      maxWidth: Math.max(0, viewportWidth - viewportGutterPx * 2),
      top: opensAbove
        ? triggerRect.top - anchorGapPx - Math.min(Math.max(tooltipHeight, 0), maxHeight)
        : triggerRect.bottom + anchorGapPx,
    };
  }
  const maxHeight = Math.max(0, viewportHeight - viewportGutterPx * 2);
  const measuredHeight = Math.min(Math.max(tooltipHeight, 0), maxHeight);
  const idealTop = triggerRect.top + (triggerRect.height - measuredHeight) / 2;
  const maximumTop = Math.max(viewportGutterPx, viewportHeight - measuredHeight - viewportGutterPx);
  const top = Math.min(Math.max(idealTop, viewportGutterPx), maximumTop);
  if (placement === "over") {
    const maxWidth = Math.max(0, triggerRect.right - viewportGutterPx);
    return { left: triggerRect.right - Math.min(Math.max(tooltipWidth, 0), maxWidth), maxHeight, maxWidth, top };
  }
  const left = triggerRect.right + anchorGapPx;
  return { left, maxHeight, maxWidth: Math.max(0, viewportWidth - left - viewportGutterPx), top };
}
