/*
 * Exports:
 * - ImageStageImage: one image the stage shows, with its alt text and an optional caption (Before, After).
 * - default WorkbenchImageStage: the one image renderer: one image, or before and after side by side sharing one view,
 *   with wheel zoom at the pointer, pinch, drag panning, click to zoom in or back to fitted, `+`/`-`/`0` keys and a
 *   zoom bar. As a pane it also offers a backdrop choice; as a dialog it fills the screen and a press outside the image
 *   dismisses it.
 */
"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ImageView, type ImageBounds } from "../../../workbench/image/image-view";
import IconButton from "../../ui/IconButton";
import RadioRow from "../../ui/RadioRow";
import { useOwnerDocument } from "../../ui/owner-document";
import { MinusIcon, PlusIcon } from "../workbench-icons";

/** Movement past this many pixels makes a press a drag rather than a click. */
const DRAG_THRESHOLD_PX = 4;
/** Wheel zoom per pixel of scroll; trackpad pinches arrive as small ctrl-wheel deltas and need more. */
const WHEEL_ZOOM_PER_PX = 0.002;
const PINCH_WHEEL_ZOOM_PER_PX = 0.01;
const WHEEL_LINE_PX = 16;

type Point = { x: number; y: number };
type Backdrop = "checker" | "light" | "dark";

const BACKDROPS: Record<Backdrop, string> = {
  checker: "bg-checkerboard",
  light: "bg-white",
  dark: "bg-neutral-900",
};

export type ImageStageImage = { alt: string; label?: string; src: string };

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

const swatch = (backdrop: Backdrop) => <span aria-hidden="true" className={`block size-3 rounded-full ring-1 ring-fg/20 ${BACKDROPS[backdrop]}`} />;

export default function WorkbenchImageStage({ images, onDismiss, variant }: {
  images: readonly ImageStageImage[];
  /** Dialog only: a press outside the image. */
  onDismiss?: () => void;
  variant: "dialog" | "pane";
}) {
  const owner = useOwnerDocument();
  const stages = useRef<Array<HTMLDivElement | null>>([]);
  const pictures = useRef<Array<HTMLImageElement | null>>([]);
  const root = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const press = useRef<{ start: Point; moved: boolean; onImage: boolean; pane: number } | null>(null);
  const [view, setView] = useState<ImageView>(ImageView.fitted);
  const [animated, setAnimated] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [backdrop, setBackdrop] = useState<Backdrop>("checker");
  const dialog = variant === "dialog";

  /** Read live, so resizes and image load never leave a stale measurement behind. Panes share one size. */
  function readBounds(pane = 0): ImageBounds {
    const stage = stages.current[pane]?.getBoundingClientRect();
    const image = pictures.current[pane];
    return {
      viewport: { width: stage?.width ?? 0, height: stage?.height ?? 0 },
      image: { width: image?.offsetWidth ?? 0, height: image?.offsetHeight ?? 0 },
    };
  }

  function stagePoint(pane: number, clientX: number, clientY: number): Point {
    const stage = stages.current[pane]?.getBoundingClientRect();
    return stage ? { x: clientX - stage.left - stage.width / 2, y: clientY - stage.top - stage.height / 2 } : { x: 0, y: 0 };
  }

  function zoomBy(factor: number) {
    setAnimated(true);
    setView(current => ImageView.zoomAt(current, factor, { x: 0, y: 0 }, readBounds()));
  }

  function reset() {
    setAnimated(true);
    setView(ImageView.fitted);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "+" || event.key === "=") zoomBy(ImageView.STEP_FACTOR);
    else if (event.key === "-") zoomBy(1 / ImageView.STEP_FACTOR);
    else if (event.key === "0") reset();
    else return;
    event.preventDefault();
  }

  useEffect(() => {
    if (dialog) root.current?.focus({ preventScroll: true });
    const frame = owner.window();
    const handleResize = () => setView(current => ImageView.clamp(current, readBounds()));
    frame.addEventListener("resize", handleResize);
    return () => frame.removeEventListener("resize", handleResize);
  }, [dialog, owner]);

  // React's wheel listener is passive, and only a non-passive one may stop the page behind from scrolling.
  useEffect(() => {
    const listeners = stages.current.slice(0, images.length).map((stage, pane) => {
      if (!stage) return () => {};
      const handleWheel = (event: WheelEvent) => {
        event.preventDefault();
        const pixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? owner.window().innerHeight : 1);
        const factor = Math.exp(-pixels * (event.ctrlKey ? PINCH_WHEEL_ZOOM_PER_PX : WHEEL_ZOOM_PER_PX));
        const point = stagePoint(pane, event.clientX, event.clientY);
        setAnimated(false);
        setView(current => ImageView.zoomAt(current, factor, point, readBounds(pane)));
      };
      stage.addEventListener("wheel", handleWheel, { passive: false });
      return () => stage.removeEventListener("wheel", handleWheel);
    });
    return () => { for (const stop of listeners) stop(); };
  }, [images.length, owner]);

  function handlePointerDown(pane: number, event: ReactPointerEvent<HTMLDivElement>) {
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = stagePoint(pane, event.clientX, event.clientY);
    pointers.current.set(event.pointerId, point);
    // A second finger turns the press into a pinch, never a click.
    press.current = pointers.current.size === 1
      ? { start: point, moved: false, onImage: event.target === pictures.current[pane], pane }
      : press.current && { ...press.current, moved: true };
  }

  function handlePointerMove(pane: number, event: ReactPointerEvent<HTMLDivElement>) {
    const previous = pointers.current.get(event.pointerId);
    if (!previous || !press.current) return;
    const point = stagePoint(pane, event.clientX, event.clientY);
    const others = [...pointers.current].filter(([id]) => id !== event.pointerId).map(([, other]) => other);
    pointers.current.set(event.pointerId, point);
    if (!press.current.moved && distance(point, press.current.start) < DRAG_THRESHOLD_PX) return;
    press.current.moved = true;
    setAnimated(false);
    const other = others[0];
    if (other) {
      const before = midpoint(previous, other);
      const after = midpoint(point, other);
      const factor = distance(point, other) / Math.max(1, distance(previous, other));
      setView(current => ImageView.panBy(
        ImageView.zoomAt(current, factor, before, readBounds(pane)),
        { x: after.x - before.x, y: after.y - before.y }, readBounds(pane),
      ));
      return;
    }
    setDragging(true);
    setView(current => ImageView.panBy(current, { x: point.x - previous.x, y: point.y - previous.y }, readBounds(pane)));
  }

  function handlePointerUp(pane: number, event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    if (pointers.current.size) return;
    const ended = press.current;
    press.current = null;
    setDragging(false);
    if (!ended || ended.moved) return;
    if (!ended.onImage) {
      onDismiss?.();
      return;
    }
    const point = stagePoint(pane, event.clientX, event.clientY);
    setAnimated(true);
    setView(current => ImageView.toggleAt(current, point, readBounds(pane)));
  }

  function handlePointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(event.pointerId);
    if (!pointers.current.size) {
      press.current = null;
      setDragging(false);
    }
  }

  const fitted = ImageView.isFitted(view);
  const zoomBar = (
    <div className={`
      flex items-center gap-1 rounded-full p-1
      ${dialog ? "absolute bottom-4 left-1/2 -translate-x-1/2 bg-[color-mix(in_srgb,var(--bg)_86%,transparent)]" : ""}
    `}>
      <IconButton disabled={view.scale <= ImageView.MIN_SCALE} display="bare" label="Zoom out" onClick={() => zoomBy(1 / ImageView.STEP_FACTOR)}>
        <MinusIcon size={16} />
      </IconButton>
      <button
        className={`
          min-w-[4.5rem] rounded-full px-2 py-1 text-center text-[0.84em] tabular-nums text-fg/muted
          transition enabled:cursor-pointer enabled:hover:text-text disabled:cursor-default
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
        `}
        aria-label="Reset zoom"
        disabled={fitted}
        type="button"
        onClick={reset}
      >
        {Math.round(view.scale * 100)}%
      </button>
      <IconButton disabled={view.scale >= ImageView.MAX_SCALE} display="bare" label="Zoom in" onClick={() => zoomBy(ImageView.STEP_FACTOR)}>
        <PlusIcon size={16} />
      </IconButton>
    </div>
  );

  return (
    <div ref={root} tabIndex={-1} onKeyDown={handleKeyDown} className={`
      outline-none
      ${dialog ? "absolute inset-0" : "flex flex-col gap-2 pb-4"}
    `}>
      {dialog ? null : (
        <div className="flex items-center gap-2 text-xs text-fg/muted">
          <RadioRow ariaLabel="Image backdrop" value={backdrop} onChange={setBackdrop} options={[
            { value: "checker", label: swatch("checker"), ariaLabel: "Checkerboard backdrop", icon: null },
            { value: "light", label: swatch("light"), ariaLabel: "Light backdrop", icon: null },
            { value: "dark", label: swatch("dark"), ariaLabel: "Dark backdrop", icon: null },
          ]} />
          <span className="ml-auto">{zoomBar}</span>
        </div>
      )}
      <div className={`
        grid
        ${dialog ? "absolute inset-0" : "gap-3"}
        ${images.length > 1 ? (dialog ? "grid-cols-2" : "grid-cols-1 sm:grid-cols-2") : "grid-cols-1"}
      `}>
        {images.map((image, pane) => (
          <figure key={pane} className="m-0 flex min-w-0 flex-col gap-1">
            {image.label ? <figcaption className="text-xs text-fg/muted">{image.label}</figcaption> : null}
            <div
              ref={element => { stages.current[pane] = element; }}
              className={`
                relative flex touch-none select-none items-center justify-center overflow-hidden
                ${dialog ? "h-full p-6" : `h-[min(60vh,40rem)] min-h-64 rounded-2xl ${BACKDROPS[backdrop]}`}
              `}
              onPointerCancel={handlePointerCancel}
              onPointerDown={event => handlePointerDown(pane, event)}
              onPointerMove={event => handlePointerMove(pane, event)}
              onPointerUp={event => handlePointerUp(pane, event)}
            >
              <img
                ref={element => { pictures.current[pane] = element; }}
                alt={image.alt}
                className={`
                  block h-auto max-h-full w-auto max-w-full will-change-transform
                  ${dialog ? "rounded-[1rem]" : ""}
                  ${dragging ? "cursor-grabbing" : fitted ? "cursor-zoom-in" : "cursor-zoom-out"}
                  ${animated ? "transition-transform duration-surface ease-surface motion-reduce:transition-none" : ""}
                `}
                draggable={false}
                src={image.src}
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
              />
            </div>
          </figure>
        ))}
      </div>
      {dialog ? zoomBar : null}
    </div>
  );
}
