/*
 * Exports:
 * - getAmbientCanvasVariant: the ambient canvas a theme shows, if any.
 * - default WorkbenchAmbientCanvas: animated theme particles filling the parent box, coloured by the theme in scope where it
 *   renders; drawn by the shared ambient worker, or on the page where the worker cannot run.
 */
"use client";
import { useEffect, useRef, useState } from "react";
import type { WorkbenchTheme } from "workbench-shared/workbench/settings/workbench-setting-definitions";
import AmbientCanvasScene, {
  type AmbientCanvasDensity,
  type AmbientCanvasSettings,
  type AmbientCanvasSize,
  type AmbientCanvasVariant,
  getAmbientCanvasColors,
} from "../../workbench/ambient/AmbientCanvasScene";
import AmbientCanvasWorkerClient, { type AmbientCanvasRenderer } from "../../workbench/ambient/AmbientCanvasWorkerClient";

const ambientWorker = new AmbientCanvasWorkerClient();

export function getAmbientCanvasVariant(theme: WorkbenchTheme): AmbientCanvasVariant | null {
  return theme === "magical-girl" || theme === "winter" ? theme : null;
}

export default function WorkbenchAmbientCanvas({
  className = "",
  density = "backdrop",
  variant,
}: {
  className?: string;
  density?: AmbientCanvasDensity;
  variant: AmbientCanvasVariant;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // A canvas transfers to the worker once, so every scene (and the page fallback after losing the worker) gets a fresh element.
  const [onPage, setOnPage] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = canvas?.parentElement;
    if (!canvas || !box) {
      return;
    }

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
    /** Theme colours resolve from the canvas itself, so a swatch inside `data-workbench-theme-preview` sparkles in its own theme. */
    const readColors = () => {
      const styles = window.getComputedStyle(canvas);
      return getAmbientCanvasColors(variant, name => styles.getPropertyValue(name));
    };
    const readSize = (): AmbientCanvasSize => ({
      height: Math.max(1, box.clientHeight),
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      width: Math.max(1, box.clientWidth),
    });
    const settings: AmbientCanvasSettings = {
      colors: readColors(),
      density,
      moving: !reducedMotion.matches,
      size: readSize(),
      variant,
    };
    const renderer: AmbientCanvasRenderer | null = (onPage ? null : ambientWorker.attach(canvas, settings, () => setOnPage(true)))
      ?? AmbientCanvasScene.start(canvas, settings);
    if (!renderer) {
      return;
    }

    const updateColors = () => renderer.setColors(readColors());
    const updateMotion = () => renderer.setMoving(!reducedMotion.matches);
    const resizeObserver = new ResizeObserver(() => {
      updateColors();
      renderer.resize(readSize());
    });
    const themeObserver = new MutationObserver(updateColors);
    resizeObserver.observe(box);
    themeObserver.observe(document.documentElement, { attributeFilter: ["data-workbench-theme"] });
    darkScheme.addEventListener("change", updateColors);
    reducedMotion.addEventListener("change", updateMotion);

    return () => {
      resizeObserver.disconnect();
      themeObserver.disconnect();
      darkScheme.removeEventListener("change", updateColors);
      reducedMotion.removeEventListener("change", updateMotion);
      renderer.dispose();
    };
  }, [density, onPage, variant]);

  return (
    <canvas
      key={`${variant}:${density}:${onPage ? "page" : "worker"}`}
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 size-full ${className}`}
    />
  );
}
