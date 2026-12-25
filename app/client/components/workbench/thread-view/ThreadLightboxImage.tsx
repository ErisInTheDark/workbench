/*
 * Exports:
 * - ThreadImageLightbox: a portal-isolated, document-level image lightbox with wheel, pinch, click and button zoom, drag
 *   panning, and Escape, X or backdrop close.
 * - default ThreadLightboxImage: render a thumbnail button that opens ThreadImageLightbox.
 */
"use client";

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import IconButton from "../../ui/IconButton";
import { useOwnerDocument } from "../../ui/owner-document";
import { MinusIcon, PlusIcon, XIcon } from "../workbench-icons";
import { LightboxView, type LightboxBounds } from "./lightbox-view";

/** Movement past this many pixels makes a press a drag rather than a click. */
const DRAG_THRESHOLD_PX = 4;
/** Wheel zoom per pixel of scroll; trackpad pinches arrive as small ctrl-wheel deltas and need more. */
const WHEEL_ZOOM_PER_PX = 0.002;
const PINCH_WHEEL_ZOOM_PER_PX = 0.01;
const WHEEL_LINE_PX = 16;

type Point = { x: number; y: number };

function joinClasses(...values: Array<string | undefined>) {
  return values.filter(Boolean).join(" ");
}

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function ThreadLightbox({ alt, onClose, src }: { alt: string; onClose: () => void; src: string }) {
  const owner = useOwnerDocument();
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const press = useRef<{ start: Point; moved: boolean; onImage: boolean } | null>(null);
  const [view, setView] = useState<LightboxView>(LightboxView.fitted);
  const [animated, setAnimated] = useState(false);
  const [dragging, setDragging] = useState(false);

  /** Read live, so resizes and image load never leave a stale measurement behind. */
  function readBounds(): LightboxBounds {
    const stage = stageRef.current?.getBoundingClientRect();
    const image = imageRef.current;
    return {
      viewport: { width: stage?.width ?? 0, height: stage?.height ?? 0 },
      image: { width: image?.offsetWidth ?? 0, height: image?.offsetHeight ?? 0 },
    };
  }

  function stagePoint(clientX: number, clientY: number): Point {
    const stage = stageRef.current?.getBoundingClientRect();
    return stage ? { x: clientX - stage.left - stage.width / 2, y: clientY - stage.top - stage.height / 2 } : { x: 0, y: 0 };
  }

  function zoomBy(factor: number) {
    setAnimated(true);
    setView(current => LightboxView.zoomAt(current, factor, { x: 0, y: 0 }, readBounds()));
  }

  function reset() {
    setAnimated(true);
    setView(LightboxView.fitted);
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
      else if (event.key === "+" || event.key === "=") zoomBy(LightboxView.STEP_FACTOR);
      else if (event.key === "-") zoomBy(1 / LightboxView.STEP_FACTOR);
      else if (event.key === "0") reset();
    }
    function handleResize() {
      setView(current => LightboxView.clamp(current, readBounds()));
    }
    const frame = owner.window();
    frame.addEventListener("keydown", handleKeyDown);
    frame.addEventListener("resize", handleResize);
    return () => {
      frame.removeEventListener("keydown", handleKeyDown);
      frame.removeEventListener("resize", handleResize);
    };
  }, [onClose, owner]);

  // React's wheel listener is passive, and only a non-passive one may stop the page behind from scrolling.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function handleWheel(event: WheelEvent) {
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? owner.window().innerHeight : 1);
      const factor = Math.exp(-pixels * (event.ctrlKey ? PINCH_WHEEL_ZOOM_PER_PX : WHEEL_ZOOM_PER_PX));
      const point = stagePoint(event.clientX, event.clientY);
      setAnimated(false);
      setView(current => LightboxView.zoomAt(current, factor, point, readBounds()));
    }
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [owner]);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = stagePoint(event.clientX, event.clientY);
    pointers.current.set(event.pointerId, point);
    // A second finger turns the press into a pinch, never a click.
    press.current = pointers.current.size === 1
      ? { start: point, moved: false, onImage: event.target === imageRef.current }
      : press.current && { ...press.current, moved: true };
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const previous = pointers.current.get(event.pointerId);
    if (!previous || !press.current) return;
    const point = stagePoint(event.clientX, event.clientY);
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
      setView(current => LightboxView.panBy(
        LightboxView.zoomAt(current, factor, before, readBounds()),
        { x: after.x - before.x, y: after.y - before.y }, readBounds(),
      ));
      return;
    }
    setDragging(true);
    setView(current => LightboxView.panBy(current, { x: point.x - previous.x, y: point.y - previous.y }, readBounds()));
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    if (pointers.current.size) return;
    const ended = press.current;
    press.current = null;
    setDragging(false);
    if (!ended || ended.moved) return;
    if (!ended.onImage) {
      onClose();
      return;
    }
    const point = stagePoint(event.clientX, event.clientY);
    setAnimated(true);
    setView(current => LightboxView.toggleAt(current, point, readBounds()));
  }

  function handlePointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    pointers.current.delete(event.pointerId);
    if (!pointers.current.size) {
      press.current = null;
      setDragging(false);
    }
  }

  const fitted = LightboxView.isFitted(view);
  return (
    <div
      aria-label={alt}
      aria-modal="true"
      className="fixed inset-0 z-50 bg-[color-mix(in_srgb,var(--bg)_74%,transparent)] backdrop-blur-sm"
      role="dialog"
      onClick={event => event.stopPropagation()}
      onContextMenu={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onPointerUp={event => event.stopPropagation()}
    >
      <div
        ref={stageRef}
        className="absolute inset-0 flex touch-none select-none items-center justify-center overflow-hidden p-6"
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <img
          ref={imageRef}
          alt={alt}
          className={`
            block h-auto max-h-[calc(100vh-3rem)] w-auto max-w-[calc(100vw-3rem)] rounded-[1rem] will-change-transform
            ${dragging ? "cursor-grabbing" : fitted ? "cursor-zoom-in" : "cursor-zoom-out"}
            ${animated ? "transition-transform duration-surface ease-surface motion-reduce:transition-none" : ""}
          `}
          draggable={false}
          src={src}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        />
      </div>
      <IconButton
        className="absolute right-4 top-4 bg-[color-mix(in_srgb,var(--bg)_86%,transparent)]"
        label="Close image"
        onClick={onClose}
      >
        <XIcon size={16} />
      </IconButton>
      <div className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--bg)_86%,transparent)] p-1">
        <IconButton disabled={view.scale <= LightboxView.MIN_SCALE} display="bare" label="Zoom out" onClick={() => zoomBy(1 / LightboxView.STEP_FACTOR)}>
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
        <IconButton
          disabled={view.scale >= LightboxView.MAX_SCALE}
          display="bare"
          label="Zoom in"
          onClick={() => zoomBy(LightboxView.STEP_FACTOR)}
        >
          <PlusIcon size={16} />
        </IconButton>
      </div>
    </div>
  );
}

export function ThreadImageLightbox({ alt, onClose, src }: { alt: string; onClose: () => void; src: string }) {
  const owner = useOwnerDocument();
  const lightbox = <ThreadLightbox alt={alt} src={src} onClose={onClose} />;
  return typeof document === "undefined" ? lightbox : createPortal(lightbox, owner.document().body);
}

export default function ThreadLightboxImage({
  alt,
  buttonClassName,
  imageClassName,
  onError,
  src,
}: {
  alt: string;
  buttonClassName?: string;
  imageClassName?: string;
  /** The image failed to load; the caller decides whether anything shows instead. */
  onError?: () => void;
  src: string;
}) {
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        className={joinClasses(
          "block overflow-hidden rounded-[1rem] bg-[color-mix(in_srgb,var(--text)_4%,transparent)] text-left transition hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft",
          buttonClassName,
        )}
        onClick={() => {
          setIsLightboxOpen(true);
        }}
      >
        <img
          src={src}
          alt={alt}
          className={joinClasses(
            "block max-w-full",
            imageClassName,
          )}
          onError={onError}
        />
      </button>

      {isLightboxOpen ? <ThreadImageLightbox alt={alt} src={src} onClose={() => setIsLightboxOpen(false)} /> : null}
    </>
  );
}
