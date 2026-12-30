/*
 * Exports:
 * - AmbientCanvasSettings: everything a scene needs to start drawing.
 * - default AmbientCanvasScene: one theme's animated scene (particles or a full-screen noise shader, AMBIENT_SCENES) on one
 *   WebGL2 canvas, run by the page or a worker. Its programs compile in the background, its baked layers paint over a
 *   few frames, and it fades in once it first shows; each frame then costs the CPU a few uniforms and draw calls.
 */
import { linkAmbientPrograms, type AmbientLinks } from "./ambient-gl";
import {
  ambientSources,
  createAmbientProgram,
  type AmbientCanvasDensity,
  type AmbientCanvasSize,
  type AmbientCanvasVariant,
  type AmbientFrame,
  type AmbientProgram,
} from "./ambient-scenes";

export type AmbientCanvasSettings = {
  colors: readonly string[];
  density: AmbientCanvasDensity;
  moving: boolean;
  /** 0..1, rolled per load: picks the scene's layout and the moment its animation starts at. */
  seed: number;
  size: AmbientCanvasSize;
  variant: AmbientCanvasVariant;
};

/** Workers without animation frames still draw, at a steady display-like pace. */
const TIMER_FRAME_MS = 1000 / 60;
const FADE_IN_MS = 700;
/** Scenes start somewhere in their first hour, so no load opens on a scene still settling from time zero. */
const START_SPREAD_MS = 3_600_000;
const frames: { request(callback: () => void): number; cancel(id: number): void } = typeof requestAnimationFrame === "function"
  ? { request: callback => requestAnimationFrame(callback), cancel: id => cancelAnimationFrame(id) }
  : { request: callback => self.setTimeout(callback, TIMER_FRAME_MS), cancel: id => self.clearTimeout(id) };

const CONTEXT_ATTRIBUTES: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  powerPreference: "low-power",
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  stencil: false,
};

type AmbientCanvas = HTMLCanvasElement | OffscreenCanvas;

export default class AmbientCanvasScene {
  readonly #canvas: AmbientCanvas;
  readonly #gl: WebGL2RenderingContext;
  #settings: AmbientCanvasSettings;
  /** Set while the programs compile; cleared once they are ready or failed. */
  #link: AmbientLinks | null = null;
  #program: AmbientProgram | null = null;
  readonly #epoch: number;
  /** When the scene first showed; 0 while it prepares. */
  #shownAt = 0;
  #frameId = 0;
  #lastFrame = -Infinity;
  #lost = false;

  /** Null where WebGL2 is unavailable; a shader that fails to compile leaves the canvas clear. */
  static start(canvas: AmbientCanvas, settings: AmbientCanvasSettings): AmbientCanvasScene | null {
    const gl = "transferControlToOffscreen" in canvas
      ? canvas.getContext("webgl2", CONTEXT_ATTRIBUTES)
      : canvas.getContext("webgl2", CONTEXT_ATTRIBUTES);
    return gl ? new AmbientCanvasScene(canvas, gl, settings) : null;
  }

  private constructor(canvas: AmbientCanvas, gl: WebGL2RenderingContext, settings: AmbientCanvasSettings) {
    this.#canvas = canvas;
    this.#gl = gl;
    this.#settings = settings;
    this.#epoch = this.#startEpoch();
    canvas.addEventListener("webglcontextlost", this.#onContextLost);
    canvas.addEventListener("webglcontextrestored", this.#onContextRestored);
    this.#prepare();
  }

  /** The clock runs on through a resize, so a scene re-laid out for its new box carries on from the same moment. */
  resize(size: AmbientCanvasSize) {
    const current = this.#settings.size;
    if (current.width === size.width && current.height === size.height && current.pixelRatio === size.pixelRatio) return;
    this.#settings = { ...this.#settings, size };
    this.#applySize();
    this.#restart();
  }

  /** Unchanged colours are ignored: a repaint rebakes every layer of a field scene. */
  setColors(colors: readonly string[]) {
    const current = this.#settings.colors;
    if (colors.length === current.length && colors.every((color, index) => color === current[index])) return;
    this.#settings = { ...this.#settings, colors };
    if (!this.#program || this.#lost) return;
    this.#program.setColors(colors);
    if (!this.#settings.moving) this.#restart();
  }

  setMoving(moving: boolean) {
    if (this.#settings.moving === moving) return;
    this.#settings = { ...this.#settings, moving };
    this.#restart();
  }

  dispose() {
    frames.cancel(this.#frameId);
    this.#frameId = 0;
    this.#canvas.removeEventListener("webglcontextlost", this.#onContextLost);
    this.#canvas.removeEventListener("webglcontextrestored", this.#onContextRestored);
    this.#gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  /** The animation clock's zero, set back by the seed's share of the start spread. */
  #startEpoch() {
    return performance.now() - this.#settings.seed * START_SPREAD_MS;
  }

  /** Starts compiling the variant's programs; frames poll them until they are ready. */
  #prepare() {
    this.#program = null;
    this.#shownAt = 0;
    this.#link = linkAmbientPrograms(this.#gl, ambientSources(this.#settings.variant));
    this.#restart();
  }

  /** The program, set up on the first frame its link is ready; null while it compiles or after it failed. */
  #ready(): AmbientProgram | null {
    if (this.#program || !this.#link) return this.#program;
    const linked = this.#link.poll();
    if (linked === "pending") return null;
    this.#link = null;
    if (!linked) return null;
    const { colors, density, seed, variant } = this.#settings;
    const program = createAmbientProgram(this.#gl, linked, variant, density, seed);
    this.#program = program;
    this.#gl.clearColor(0, 0, 0, 0);
    program.setColors(colors);
    this.#applySize();
    return program;
  }

  #applySize() {
    const program = this.#program;
    if (!program || this.#lost) return;
    const { size } = this.#settings;
    const backing = program.backing(size);
    if (this.#canvas.width !== backing.width) this.#canvas.width = backing.width;
    if (this.#canvas.height !== backing.height) this.#canvas.height = backing.height;
    this.#gl.viewport(0, 0, backing.width, backing.height);
    program.resize(size);
  }

  #restart() {
    frames.cancel(this.#frameId);
    this.#frameId = 0;
    this.#lastFrame = -Infinity;
    this.#render();
  }

  readonly #render = () => {
    this.#frameId = 0;
    if (this.#lost) return;
    const program = this.#ready();
    if (!program) {
      if (this.#link) this.#frameId = frames.request(this.#render);
      return;
    }
    const now = performance.now();
    const shown = this.#shownAt > 0;
    const fade = !shown ? 0 : this.#settings.moving ? Math.min(1, (now - this.#shownAt) / FADE_IN_MS) : 1;
    let frame: AmbientFrame = "refreshing";
    // Half a frame of slack keeps a capped rate from skipping every other display frame.
    if (now - this.#lastFrame >= program.frameMs - TIMER_FRAME_MS / 2) {
      this.#lastFrame = now;
      frame = program.draw(now - this.#epoch, fade);
      if (!shown && frame !== "preparing") this.#shownAt = now;
    }
    // A still scene keeps drawing until its layers finish, then once more to show at full strength.
    if (this.#settings.moving || frame !== "done" || !shown) this.#frameId = frames.request(this.#render);
  };

  readonly #onContextLost = (event: Event) => {
    // Cancelling the default lets the browser restore the context.
    event.preventDefault();
    this.#lost = true;
    frames.cancel(this.#frameId);
    this.#frameId = 0;
  };

  readonly #onContextRestored = () => {
    this.#lost = false;
    this.#prepare();
  };
}
