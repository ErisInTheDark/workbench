/*
 * Exports:
 * - LightboxView: an open lightbox image's zoom and pan, relative to the image fitted inside the viewport.
 * - LightboxBounds: the viewport and the fitted (unzoomed) image size a view is clamped against.
 * - LightboxView namespace: zoom in or out anchored at a point, free panning that never loses the image, and the click toggle back to fitted.
 */

interface Size { width: number; height: number }
interface Point { x: number; y: number }

/** `scale` multiplies the fitted image; `x`/`y` move its centre away from the viewport centre, in screen pixels. */
export interface LightboxView { scale: number; x: number; y: number }

export interface LightboxBounds { viewport: Size; image: Size }

export namespace LightboxView {
  /** Zooming out shrinks below the fitted size, so large images can be seen with room around them. */
  export const MIN_SCALE = 0.1;
  export const MAX_SCALE = 8;
  /** Where a click on the fitted image zooms to. */
  export const CLICK_SCALE = 2.5;
  /** Each button press multiplies or divides the scale by this. */
  export const STEP_FACTOR = 1.5;
  /** How much of the image a pan always leaves on screen, so it can be grabbed back. */
  export const KEEP_VISIBLE_PX = 48;

  export const fitted: LightboxView = { scale: 1, x: 0, y: 0 };

  /** `|| 0` folds the -0 a zero edge yields back to 0. */
  function limit(value: number, edge: number) {
    return Math.min(edge, Math.max(-edge, value)) || 0;
  }

  /** The image pans freely and stops only where less than `KEEP_VISIBLE_PX` of it would remain on screen. */
  export function clamp(view: LightboxView, bounds: LightboxBounds): LightboxView {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale));
    const edge = (image: number, viewport: number) => Math.max(0, (image * scale + viewport) / 2 - Math.min(KEEP_VISIBLE_PX, image * scale));
    const edgeX = edge(bounds.image.width, bounds.viewport.width);
    const edgeY = edge(bounds.image.height, bounds.viewport.height);
    return { scale, x: limit(view.x, edgeX), y: limit(view.y, edgeY) };
  }

  /** Scale by `factor` keeping the image pixel under `point` (relative to the viewport centre) where it is. */
  export function zoomAt(view: LightboxView, factor: number, point: Point, bounds: LightboxBounds): LightboxView {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
    const ratio = scale / view.scale;
    return clamp({ scale, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio }, bounds);
  }

  export function panBy(view: LightboxView, delta: Point, bounds: LightboxBounds): LightboxView {
    return clamp({ ...view, x: view.x + delta.x, y: view.y + delta.y }, bounds);
  }

  export function isFitted(view: LightboxView) {
    return view.scale === fitted.scale && view.x === 0 && view.y === 0;
  }

  /** A click on the fitted image zooms into the clicked spot; any other view returns to fitted. */
  export function toggleAt(view: LightboxView, point: Point, bounds: LightboxBounds): LightboxView {
    return isFitted(view) ? zoomAt(view, CLICK_SCALE, point, bounds) : fitted;
  }
}
