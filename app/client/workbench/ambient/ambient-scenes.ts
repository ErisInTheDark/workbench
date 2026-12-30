/*
 * Exports:
 * - AmbientCanvasVariant: themes with an ambient canvas.
 * - AmbientCanvasDensity: the app backdrop, or a small preview such as a theme swatch.
 * - AmbientCanvasSize: CSS box size and capped device pixel ratio a scene draws at.
 * - AmbientFrame: what a drawn frame showed: nothing yet while a scene prepares, or the scene with or without work left.
 * - AmbientProgram: one scene's linked passes the host drives: backing size, uniforms and one draw per frame.
 * - AmbientScene: a registry entry, particles or a full-screen field shader.
 * - AMBIENT_SCENES: the scene each ambient theme draws.
 * - isAmbientCanvasVariant: whether a theme draws an ambient canvas.
 * - ambientColorVariables: the theme variables a variant's colours come from, in the order its scene reads them.
 * - getAmbientCanvasColors: the colours a variant draws with, through a reader that resolves theme variables.
 * - ambientSources: a variant's shader sources for each pass, to link.
 * - createAmbientProgram: drive a variant's linked passes at a density, laid out by a seed.
 */
import type { WorkbenchTheme } from "workbench-shared/workbench/settings/workbench-setting-definitions";
import { createFieldProgram, fieldSources, type AmbientFieldScene } from "./ambient-field";
import type { AmbientPasses, AmbientShaderSources } from "./ambient-gl";
import { createParticleProgram, PARTICLE_SOURCES, type AmbientParticleScene } from "./ambient-particles";
import CLOUDS_SCENE from "./scenes/clouds-scene";
import FOREST_SCENE from "./scenes/forest-scene";
import SPACE_SCENE from "./scenes/space-scene";

export type AmbientCanvasDensity = "backdrop" | "preview";
export type AmbientCanvasSize = { height: number; pixelRatio: number; width: number };

/** "preparing": nothing shown yet; "refreshing": the scene shown while new layers still paint; "done": nothing left. */
export type AmbientFrame = "preparing" | "refreshing" | "done";

export interface AmbientProgram {
  /** Minimum time between drawn frames; 0 draws every animation frame. */
  readonly frameMs: number;
  /** Canvas backing size in device pixels for a CSS box. */
  backing(size: AmbientCanvasSize): { height: number; width: number };
  resize(size: AmbientCanvasSize): void;
  setColors(colors: readonly string[]): void;
  /** `fade` (0..1) scales the whole frame's opacity, so a scene eases in once it first shows. */
  draw(elapsedMs: number, fade: number): AmbientFrame;
}

export type AmbientScene = AmbientParticleScene | AmbientFieldScene;

export const AMBIENT_SCENES = {
  "magical-girl": {
    kind: "particles",
    preset: {
      colorSource: "theme",
      colors: ["#ffd7f0", "#d9c7ff", "#fff8fd"],
      countDivisor: 14000,
      draw: "sparkle",
      maxCount: 132,
      minCount: 38,
      brightAbove: 0.82,
      brightOpacity: [0.24, 0.16],
      dimOpacity: [0.055, 0.13],
      durationMs: [6200, 7800],
      radius: [0.58, 1.15],
      vx: [-1.8, 3.6],
      vy: [3.2, 8.8],
    },
  },
  winter: {
    kind: "particles",
    preset: {
      colorSource: "preset",
      colors: ["#ffffff", "#fbfdff", "#f1f8ff"],
      countDivisor: 12500,
      draw: "snow",
      maxCount: 150,
      minCount: 42,
      brightAbove: 0.74,
      brightOpacity: [0.22, 0.12],
      dimOpacity: [0.075, 0.13],
      durationMs: [8200, 9200],
      radius: [0.85, 1.85],
      vx: [-2.4, 4.8],
      vy: [4.4, 9.4],
    },
  },
  space: SPACE_SCENE,
  clouds: CLOUDS_SCENE,
  forest: FOREST_SCENE,
} as const satisfies Partial<Record<WorkbenchTheme, AmbientScene>>;

export type AmbientCanvasVariant = keyof typeof AMBIENT_SCENES;

export function isAmbientCanvasVariant(theme: WorkbenchTheme): theme is AmbientCanvasVariant {
  return Object.hasOwn(AMBIENT_SCENES, theme);
}

const THEME_PARTICLE_VARIABLES = ["--accent", "--text", "--selection"] as const;

export function ambientColorVariables(variant: AmbientCanvasVariant): readonly string[] {
  const scene: AmbientScene = AMBIENT_SCENES[variant];
  if (scene.kind === "field") return ["--bg", ...scene.colorVars];
  return scene.preset.colorSource === "theme" ? THEME_PARTICLE_VARIABLES : [];
}

export function getAmbientCanvasColors(variant: AmbientCanvasVariant, readVariable: (name: string) => string): string[] {
  const scene: AmbientScene = AMBIENT_SCENES[variant];
  const themed = ambientColorVariables(variant).map(readVariable);
  return scene.kind === "field" ? themed : [...themed, ...scene.preset.colors];
}

export function ambientSources(variant: AmbientCanvasVariant): AmbientPasses<AmbientShaderSources> {
  const scene: AmbientScene = AMBIENT_SCENES[variant];
  return scene.kind === "field" ? fieldSources(scene) : { main: PARTICLE_SOURCES };
}

/** `seed` (0..1) picks a field scene's layout; particles already roll their own. */
export function createAmbientProgram(
  gl: WebGL2RenderingContext,
  programs: AmbientPasses<WebGLProgram>,
  variant: AmbientCanvasVariant,
  density: AmbientCanvasDensity,
  seed: number,
): AmbientProgram {
  const scene: AmbientScene = AMBIENT_SCENES[variant];
  return scene.kind === "field"
    ? createFieldProgram(gl, programs, scene, seed)
    : createParticleProgram(gl, programs.main, scene.preset, density);
}
