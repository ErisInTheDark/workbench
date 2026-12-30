/*
 * Exports:
 * - getAmbientCanvasVariant: the ambient canvas a theme shows, if any.
 * - default WorkbenchAmbientCanvas: a theme's animated ambient scene filling the parent box, coloured by the theme in
 *   scope where it renders and laid out by a seed rolled per mount; drawn by the shared ambient worker, or on the page
 *   where the worker cannot run.
 */
"use client";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { WorkbenchTheme } from "workbench-shared/workbench/settings/workbench-setting-definitions";
import {
  ambientColorVariables,
  getAmbientCanvasColors,
  isAmbientCanvasVariant,
  type AmbientCanvasDensity,
  type AmbientCanvasSize,
  type AmbientCanvasVariant,
} from "../../workbench/ambient/ambient-scenes";
import AmbientCanvasScene, { type AmbientCanvasSettings } from "../../workbench/ambient/AmbientCanvasScene";
import AmbientCanvasWorkerClient, { type AmbientCanvasRenderer } from "../../workbench/ambient/AmbientCanvasWorkerClient";

const ambientWorker = new AmbientCanvasWorkerClient();

export function getAmbientCanvasVariant(theme: WorkbenchTheme): AmbientCanvasVariant | null {
  return isAmbientCanvasVariant(theme) ? theme : null;
}

/*
 * Each theme variable resolves as the colour of its own hidden probe beside the canvas, so `light-dark()` follows the
 * box's colour scheme. Probes keep their styles: restyling an element just to read it can return its previous colour
 * when the read lands mid-frame (a resize callback), and the scene would paint every colour as the inherited text.
 */
function ColorProbes({ probesRef, variant }: { probesRef: RefObject<HTMLSpanElement | null>; variant: AmbientCanvasVariant }) {
  return (
    <span aria-hidden="true" className="invisible absolute size-0 overflow-hidden" ref={probesRef}>
      {ambientColorVariables(variant).map(name => <span data-variable={name} key={name} style={{ color: `var(${name})` }} />)}
    </span>
  );
}

function readThemeColors(probes: HTMLElement, variant: AmbientCanvasVariant) {
  const view = probes.ownerDocument.defaultView ?? window;
  const byName = new Map([...probes.children].map(probe => [probe.getAttribute("data-variable"), probe]));
  return getAmbientCanvasColors(variant, name => {
    const probe = byName.get(name);
    return probe ? view.getComputedStyle(probe).color : "";
  });
}

export default function WorkbenchAmbientCanvas({ className = "", density = "backdrop", variant }: {
  className?: string;
  density?: AmbientCanvasDensity;
  variant: AmbientCanvasVariant;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probesRef = useRef<HTMLSpanElement>(null);
  const [seed] = useState(Math.random);
  // A canvas transfers to the worker once, so every scene (and the page fallback after losing the worker) gets a fresh element.
  const [onPage, setOnPage] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const probes = probesRef.current;
    const box = canvas?.parentElement;
    if (!canvas || !probes || !box) {
      return;
    }

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const readColors = () => readThemeColors(probes, variant);
    const readSize = (): AmbientCanvasSize => ({
      height: Math.max(1, box.clientHeight),
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      width: Math.max(1, box.clientWidth),
    });
    const settings: AmbientCanvasSettings = {
      colors: readColors(),
      density,
      moving: !reducedMotion.matches,
      seed,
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
    // Colours change with the theme attribute, a preview box's theme or forced scheme, and late or reloaded stylesheets.
    const themeObserver = new MutationObserver(updateColors);
    const page = canvas.ownerDocument;
    resizeObserver.observe(box);
    themeObserver.observe(page.documentElement, { attributeFilter: ["data-workbench-theme"] });
    themeObserver.observe(page.head, { childList: true, subtree: true, characterData: true });
    const preview = canvas.closest("[data-workbench-theme-preview]");
    if (preview) themeObserver.observe(preview, { attributeFilter: ["data-workbench-theme-preview", "style"] });
    darkScheme.addEventListener("change", updateColors);
    reducedMotion.addEventListener("change", updateMotion);

    return () => {
      resizeObserver.disconnect();
      themeObserver.disconnect();
      darkScheme.removeEventListener("change", updateColors);
      reducedMotion.removeEventListener("change", updateMotion);
      renderer.dispose();
    };
  }, [density, onPage, seed, variant]);

  return <>
    <canvas
      key={`${variant}:${density}:${onPage ? "page" : "worker"}`}
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 size-full ${className}`}
    />
    <ColorProbes probesRef={probesRef} variant={variant} />
  </>;
}
