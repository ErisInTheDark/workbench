/*
 * Exports:
 * - default ThreadJumpLayer: carry a thread viewport's reader to the requested item, or to a far end. A drawn item
 *   close by is glided to. A far or unloaded one is loaded and reached by a flight: the transcript speeds up and smears into passing lines
 *   of text, then slows into the item. Lives in the viewport's overlay.
 */
"use client";

import { useEffect, useRef } from "react";

import { useThreadScrollViewportContext, type ThreadFlightFrame } from "../thread-scroll-viewport-context";
import { findThreadJumpAnchor, THREAD_GLIDE_REACH_VIEWPORTS } from "./thread-jump-anchors";
import useThreadJump from "./use-thread-jump";

const MAX_CONTENT_BLUR_PX = 7;
const STREAK_TRAIL_STEPS = 8;
/** Seconds of travel one trail covers. */
const STREAK_TRAIL_SECONDS = 0.03;
const STREAK_WORDS = "the plan reads thread history from loaded turns while moments keep their place and older pages wait until a reader scrolls back through them again".split(" ");

/** Lines shaped like a transcript: paragraphs of ragged text with a short ask on the right between them. */
function streakLines(count: number) {
  return Array.from({ length: count }, (_, line) => {
    const place = line % 9;
    if (place === 0 || place === 2) return null;
    const words = place === 1 ? 4 + (line * 3) % 4 : 9 + (line * 7) % 8;
    const text = Array.from({ length: words }, (_, word) => STREAK_WORDS[(line * 5 + word * 3) % STREAK_WORDS.length]).join(" ");
    return { text, ask: place === 1 };
  });
}

/**
 * Paints passing text for a flight over a viewport, in step with its scroll speed, and blurs and veils the transcript
 * behind it. Both effects live on viewport-sized overlay elements: styling the transcript itself would restyle and
 * repaint all of it every frame.
 */
function createFlightPainter(canvas: HTMLCanvasElement, viewport: HTMLElement, blurLayer: HTMLElement, veilLayer: HTMLElement) {
  const context = canvas.getContext("2d");
  const { width, height } = canvas.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  canvas.width = width * scale;
  canvas.height = height * scale;
  const style = getComputedStyle(viewport);
  const fontSize = Number.parseFloat(style.fontSize) || 16;
  const lineHeight = fontSize * 1.6;
  const column = viewport.querySelector("[data-thread-transcript], [data-standalone-thread-render-surface]")?.getBoundingClientRect();
  const bounds = viewport.getBoundingClientRect();
  const inset = fontSize * 1.4;
  const left = (column ? column.left - bounds.left : 0) + inset;
  const columnWidth = Math.max(0, (column?.width ?? width) - inset * 2);
  const font = `${style.fontWeight} ${fontSize}px ${style.fontFamily}`;
  if (context) context.font = font;
  const lines = streakLines(Math.ceil(height / lineHeight) + 18).map(line => line && {
    text: line.text,
    x: line.ask && context ? left + columnWidth - Math.min(columnWidth, context.measureText(line.text).width) : left,
  });
  const wrap = lines.length * lineHeight;
  let offset = 0;
  let previous = performance.now();
  return ({ velocity, veil }: ThreadFlightFrame) => {
    const now = performance.now();
    offset += velocity * Math.min(0.05, (now - previous) / 1000);
    previous = now;
    const blur = Math.min(MAX_CONTENT_BLUR_PX, Math.abs(velocity) / 450);
    blurLayer.style.backdropFilter = blur > 0.2 ? `blur(${blur.toFixed(1)}px)` : "";
    veilLayer.style.opacity = String(veil ** 3);
    if (!context) return;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    if (veil <= 0) return;
    context.font = font;
    context.fillStyle = style.color;
    context.textBaseline = "top";
    for (let step = 0; step < STREAK_TRAIL_STEPS; step += 1) {
      context.globalAlpha = veil ** 1.5 * 0.55 / (1 + step * 0.8);
      // Scrolling down moves the text up the screen; its trail hangs where it just was.
      const trail = velocity * STREAK_TRAIL_SECONDS * step / STREAK_TRAIL_STEPS;
      lines.forEach((line, index) => {
        if (!line) return;
        const y = (((index * lineHeight - offset + trail) % wrap) + wrap) % wrap - lineHeight * 6;
        if (y < -lineHeight || y > height) return;
        context.fillText(line.text, line.x, y, columnWidth);
      });
    }
  };
}

export default function ThreadJumpLayer() {
  const viewportContext = useThreadScrollViewportContext();
  const target = useThreadJump.target();
  const canvas = useRef<HTMLCanvasElement>(null);
  const blurLayer = useRef<HTMLDivElement>(null);
  const veilLayer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const viewport = viewportContext.getViewport();
    const jumps = viewportContext.jumps;
    if (!target || !jumps || !viewport) return;
    let current = true;
    let stopWatching = () => {};
    const find = (itemId: string) => findThreadJumpAnchor(viewport, itemId);
    const distance = (element: HTMLElement) => element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    /** Resolves once the transcript has drawn the item; false when this jump was replaced first. */
    const drawn = (itemId: string) => new Promise<boolean>((resolve) => {
      const check = () => {
        if (current && !find(itemId)) return false;
        stopWatching();
        resolve(current);
        return true;
      };
      if (!check()) stopWatching = viewportContext.onReaderMoved(check);
    });
    const fly = (arrive: Parameters<typeof viewportContext.flyToContent>[0], direction: "up" | "down") => (
      canvas.current && blurLayer.current && veilLayer.current ? viewportContext.flyToContent(
        arrive, direction, createFlightPainter(canvas.current, viewport, blurLayer.current, veilLayer.current),
      ) : Promise.resolve()
    );
    const travel = async () => {
      if ("end" in target) {
        await fly(async () => () => "end", "down");
        // Landed, the end's own glide settles there and follows it. A reader who took over mid-flight is left alone.
        if (current && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < viewport.clientHeight) viewportContext.revealEnd();
        jumps.finish(target);
        return;
      }
      const shown = find(target.itemId);
      if (shown && Math.abs(distance(shown)) < viewport.clientHeight * THREAD_GLIDE_REACH_VIEWPORTS) {
        await viewportContext.revealContent(() => find(target.itemId), "glide");
      } else {
        // An item the thread hides is reached at the shown item standing in its place.
        await fly(async () => {
          const landing = shown ? target.itemId : await jumps.load(target);
          return landing && await drawn(landing) ? () => find(landing) : null;
        }, shown ? (distance(shown) < 0 ? "up" : "down") : target.toward ?? "up");
      }
      jumps.finish(target);
    };
    void travel();
    return () => {
      current = false;
      stopWatching();
    };
  }, [target, viewportContext]);

  return <>
    <div ref={blurLayer} aria-hidden="true" className="absolute inset-0" />
    <div ref={veilLayer} aria-hidden="true" className="absolute inset-0 bg-[var(--app-bg-solid)] opacity-0" />
    <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 size-full" />
  </>;
}
