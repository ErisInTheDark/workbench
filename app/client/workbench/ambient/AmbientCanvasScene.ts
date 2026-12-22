/*
 * Exports:
 * - AmbientCanvasVariant: supported ambient canvas theme variants.
 * - AmbientCanvasDensity: the app backdrop, or a small preview such as a theme swatch.
 * - AmbientCanvasSize: CSS box size and capped device pixel ratio a scene draws at.
 * - AmbientCanvasSettings: everything a scene needs to start drawing.
 * - getAmbientCanvasColors: the colours a variant draws with, reading theme variables when the variant follows the theme.
 * - default AmbientCanvasScene: animated theme particles drawn by a WebGL2 shader on one canvas, run by the page or a
 *   worker; each frame costs the CPU one uniform and one draw call.
 */
export type AmbientCanvasVariant = "magical-girl" | "winter";
export type AmbientCanvasDensity = "backdrop" | "preview";
export type AmbientCanvasSize = { height: number; pixelRatio: number; width: number };
export type AmbientCanvasSettings = {
  colors: readonly string[];
  density: AmbientCanvasDensity;
  moving: boolean;
  size: AmbientCanvasSize;
  variant: AmbientCanvasVariant;
};

/** `base + span * random`, drawn per particle. */
type Spread = readonly [base: number, span: number];

type AmbientPreset = {
  colorSource: "theme" | "preset";
  colors: string[];
  countDivisor: number;
  draw: "snow" | "sparkle";
  maxCount: number;
  minCount: number;
  /** Bright accents roll above this. */
  brightAbove: number;
  brightOpacity: Spread;
  dimOpacity: Spread;
  durationMs: Spread;
  radius: Spread;
  vx: Spread;
  vy: Spread;
};

/** How densely and brightly particles fill a box; previews are small, so they need far more per area to read. */
type AmbientDensity = {
  countScale: number;
  maxCount: number | null;
  minCount: number | null;
  opacityScale: number;
  /** Small boxes wrap drift vertically so particles stay visible for their whole life. */
  wrap: boolean;
};

const AMBIENT_PRESETS: Record<AmbientCanvasVariant, AmbientPreset> = {
  "magical-girl": {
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
  winter: {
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
};

const AMBIENT_DENSITIES: Record<AmbientCanvasDensity, AmbientDensity> = {
  backdrop: { countScale: 1, maxCount: null, minCount: null, opacityScale: 1, wrap: false },
  preview: { countScale: 5.5, maxCount: 60, minCount: 12, opacityScale: 2.2, wrap: true },
};

const MAX_COLORS = 6;
const UINT32_RANGE = 2 ** 32;

/** Workers without animation frames still draw, at a steady display-like pace. */
const TIMER_FRAME_MS = 1000 / 60;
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

/*
 * Every particle is a pure function of (slot, generation, seed): a slot keeps one lifetime, its generation is how many
 * lifetimes have passed, and each generation rolls fresh colour, opacity, size, drift and start point. Time arrives as
 * integer milliseconds so `age = time % duration` stays exact however long the page stays open.
 */
const VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

const float FADE_PORTION = 0.28;
const float WOBBLE_RATE = 0.55;
const float WOBBLE_PX = 2.4;
const float BOOST_ABOVE = 0.84;
const float BOOST = 1.07;
const float SNOW_HALO = 2.2;
const float SPARKLE_ARM = 2.2;
const float SPARKLE_DOT = 0.62;
const float SPARKLE_LINE = 1.1;
const float AA_MARGIN_PX = 2.0;

uniform uint u_time;
uniform uint u_seed;
uniform vec2 u_size;
uniform float u_pixelRatio;
uniform bool u_sparkle;
uniform bool u_wrap;
uniform float u_opacityScale;
uniform float u_brightAbove;
uniform vec2 u_brightOpacity;
uniform vec2 u_dimOpacity;
uniform vec2 u_durationMs;
uniform vec2 u_radius;
uniform vec2 u_vx;
uniform vec2 u_vy;
uniform vec4 u_colors[${MAX_COLORS}];
uniform int u_colorCount;

out vec4 v_color;
out float v_opacity;
out float v_pointSize;
out vec2 v_shape;

uint hash(uint x) {
  x ^= x >> 16; x *= 0x7feb352du;
  x ^= x >> 15; x *= 0x846ca68bu;
  x ^= x >> 16;
  return x;
}

float roll(uint slot, uint generation, uint field) {
  return float(hash(hash(hash(u_seed ^ field) ^ generation) ^ slot)) / ${UINT32_RANGE}.0;
}

float spread(vec2 range, float r) { return range.x + range.y * r; }

void main() {
  uint slot = uint(gl_VertexID);
  // Generation 0 holds slot-wide rolls; lifetimes count from 1.
  uint duration = uint(spread(u_durationMs, roll(slot, 0u, 0u)));
  uint local = u_time + uint(roll(slot, 0u, 1u) * float(duration));
  uint generation = local / duration + 1u;
  float age = float(local % duration);

  float x0 = roll(slot, generation, 0u) * u_size.x;
  float y0 = roll(slot, generation, 1u) * u_size.y;
  bool bright = roll(slot, generation, 2u) > u_brightAbove;
  float maxOpacity = bright ? spread(u_brightOpacity, roll(slot, generation, 3u)) : spread(u_dimOpacity, roll(slot, generation, 3u));
  float radius = spread(u_radius, roll(slot, generation, 4u));
  float vx = spread(u_vx, roll(slot, generation, 5u));
  float vy = spread(u_vy, roll(slot, generation, 6u)) * (roll(slot, generation, 7u) > BOOST_ABOVE ? BOOST : 1.0);
  int colorIndex = min(int(roll(slot, generation, 8u) * float(u_colorCount)), u_colorCount - 1);

  float phase = age / float(duration);
  float fade = min(min(1.0, phase / FADE_PORTION), min(1.0, (1.0 - phase) / FADE_PORTION));
  float opacity = min(1.0, max(0.0, fade) * maxOpacity * u_opacityScale);
  float seconds = age / 1000.0;
  float x = x0 + vx * seconds + sin(seconds * WOBBLE_RATE + x0) * WOBBLE_PX;
  float y = y0 + vy * seconds;
  if (u_wrap) y = mod(y, u_size.y + 8.0);

  float extent;
  if (u_sparkle) {
    float sparkleRadius = radius * (0.76 + opacity * 0.75);
    v_shape = vec2(sparkleRadius * SPARKLE_ARM, sparkleRadius * SPARKLE_DOT) * u_pixelRatio;
    extent = sparkleRadius * SPARKLE_ARM + SPARKLE_LINE * 0.5;
  } else {
    v_shape = vec2(radius, radius * SNOW_HALO) * u_pixelRatio;
    extent = radius * SNOW_HALO;
  }

  v_color = u_colors[colorIndex];
  v_opacity = opacity;
  v_pointSize = (extent * 2.0 + AA_MARGIN_PX) * u_pixelRatio;
  gl_PointSize = v_pointSize;
  gl_Position = vec4(x / u_size.x * 2.0 - 1.0, 1.0 - y / u_size.y * 2.0, 0.0, 1.0);
}
`;

/* Canvas 2D semantics per particle: each shape is coverage * opacity * colour alpha, the second composited over the first. */
const FRAGMENT_SHADER = `#version 300 es
precision highp float;

const float SNOW_HALO_ALPHA = 0.32;
const float SPARKLE_DOT_ALPHA = 0.5;
const float SPARKLE_LINE = 1.1;

uniform bool u_sparkle;
uniform float u_pixelRatio;

in vec4 v_color;
in float v_opacity;
in float v_pointSize;
in vec2 v_shape;

out vec4 outColor;

float cover(float inside) { return clamp(inside + 0.5, 0.0, 1.0); }

void main() {
  vec2 p = (gl_PointCoord - 0.5) * v_pointSize;
  float base = v_opacity * v_color.a;
  float under;
  float over;
  if (u_sparkle) {
    float halfLine = SPARKLE_LINE * 0.5 * u_pixelRatio;
    float across = cover(halfLine - abs(p.y)) * cover(v_shape.x - abs(p.x));
    float down = cover(halfLine - abs(p.x)) * cover(v_shape.x - abs(p.y));
    under = max(across, down) * base;
    over = cover(v_shape.y - length(p)) * base * SPARKLE_DOT_ALPHA;
  } else {
    float reach = length(p);
    under = cover(v_shape.x - reach) * base;
    over = cover(v_shape.y - reach) * base * SNOW_HALO_ALPHA;
  }
  float alpha = over + under * (1.0 - over);
  if (alpha <= 0.0) discard;
  outColor = vec4(v_color.rgb * alpha, alpha);
}
`;

export function getAmbientCanvasColors(variant: AmbientCanvasVariant, readVariable: (name: string) => string): string[] {
  const preset = AMBIENT_PRESETS[variant];
  if (preset.colorSource === "preset") {
    return preset.colors;
  }

  const accent = readVariable("--accent").trim() || "#ff86d5";
  const text = readVariable("--text").trim() || "#ffe4f6";
  const selection = readVariable("--selection").trim() || "#ff86d54d";
  return [accent, text, selection, ...preset.colors];
}

function getParticleCount(width: number, height: number, preset: AmbientPreset, density: AmbientDensity) {
  const count = Math.floor((width * height * density.countScale) / preset.countDivisor);
  return Math.min(density.maxCount ?? preset.maxCount, Math.max(density.minCount ?? preset.minCount, count));
}

let colorProbe: OffscreenCanvasRenderingContext2D | null | undefined;

/** Any CSS colour as straight-alpha RGBA in 0..1, resolved by the browser's own colour parser. */
function toRgba(color: string): [number, number, number, number] {
  colorProbe ??= typeof OffscreenCanvas === "function"
    ? new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })
    : null;
  if (!colorProbe) return [1, 1, 1, 1];
  colorProbe.clearRect(0, 0, 1, 1);
  colorProbe.fillStyle = color;
  colorProbe.fillRect(0, 0, 1, 1);
  const [red = 255, green = 255, blue = 255, alpha = 255] = colorProbe.getImageData(0, 0, 1, 1).data;
  return [red / 255, green / 255, blue / 255, alpha / 255];
}

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  console.warn(`Ambient canvas shader failed: ${gl.getShaderInfoLog(shader) ?? "unknown error"}`);
  gl.deleteShader(shader);
  return null;
}

function link(gl: WebGL2RenderingContext) {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = vertex && fragment ? gl.createProgram() : null;
  if (!program || !vertex || !fragment) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
  console.warn(`Ambient canvas shader failed: ${gl.getProgramInfoLog(program) ?? "unknown error"}`);
  gl.deleteProgram(program);
  return null;
}

type AmbientCanvas = HTMLCanvasElement | OffscreenCanvas;

export default class AmbientCanvasScene {
  readonly #canvas: AmbientCanvas;
  readonly #density: AmbientDensity;
  readonly #gl: WebGL2RenderingContext;
  readonly #preset: AmbientPreset;
  #colors: readonly string[];
  #count = 0;
  #epoch = 0;
  #frameId = 0;
  readonly #locations = new Map<string, WebGLUniformLocation | null>();
  #lost = false;
  #moving: boolean;
  #program: WebGLProgram | null = null;
  #size: AmbientCanvasSize = { height: 0, pixelRatio: 0, width: 0 };

  /** Null where WebGL2 or the shader is unavailable; the canvas then stays clear. */
  static start(canvas: AmbientCanvas, settings: AmbientCanvasSettings): AmbientCanvasScene | null {
    const gl = "transferControlToOffscreen" in canvas
      ? canvas.getContext("webgl2", CONTEXT_ATTRIBUTES)
      : canvas.getContext("webgl2", CONTEXT_ATTRIBUTES);
    if (!gl) return null;
    const scene = new AmbientCanvasScene(canvas, gl, settings);
    return scene.#program ? scene : null;
  }

  private constructor(canvas: AmbientCanvas, gl: WebGL2RenderingContext, settings: AmbientCanvasSettings) {
    this.#canvas = canvas;
    this.#gl = gl;
    this.#preset = AMBIENT_PRESETS[settings.variant];
    this.#density = AMBIENT_DENSITIES[settings.density];
    this.#colors = settings.colors;
    this.#moving = settings.moving;
    canvas.addEventListener("webglcontextlost", this.#onContextLost);
    canvas.addEventListener("webglcontextrestored", this.#onContextRestored);
    this.#prepare();
    this.resize(settings.size);
  }

  /** Resizing reseeds the box, so particles fill a new size evenly. */
  resize(size: AmbientCanvasSize) {
    const current = this.#size;
    if (current.width === size.width && current.height === size.height && current.pixelRatio === size.pixelRatio) return;
    this.#size = size;
    this.#canvas.width = Math.floor(size.width * size.pixelRatio);
    this.#canvas.height = Math.floor(size.height * size.pixelRatio);
    this.#count = getParticleCount(size.width, size.height, this.#preset, this.#density);
    this.#epoch = performance.now();
    this.#uploadField();
    this.#restart();
  }

  setColors(colors: readonly string[]) {
    this.#colors = colors;
    this.#uploadColors();
    if (!this.#moving) this.#restart();
  }

  setMoving(moving: boolean) {
    if (this.#moving === moving) return;
    this.#moving = moving;
    this.#restart();
  }

  dispose() {
    frames.cancel(this.#frameId);
    this.#frameId = 0;
    this.#canvas.removeEventListener("webglcontextlost", this.#onContextLost);
    this.#canvas.removeEventListener("webglcontextrestored", this.#onContextRestored);
    this.#gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  /** Builds the program and the uniforms that only change with the variant, density or colours. */
  #prepare() {
    const gl = this.#gl;
    this.#locations.clear();
    this.#program = link(gl);
    if (!this.#program) return;
    gl.useProgram(this.#program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    const preset = this.#preset;
    gl.uniform1i(this.#uniform("u_sparkle"), preset.draw === "sparkle" ? 1 : 0);
    gl.uniform1i(this.#uniform("u_wrap"), this.#density.wrap ? 1 : 0);
    gl.uniform1f(this.#uniform("u_opacityScale"), this.#density.opacityScale);
    gl.uniform1f(this.#uniform("u_brightAbove"), preset.brightAbove);
    gl.uniform2f(this.#uniform("u_brightOpacity"), ...preset.brightOpacity);
    gl.uniform2f(this.#uniform("u_dimOpacity"), ...preset.dimOpacity);
    gl.uniform2f(this.#uniform("u_durationMs"), ...preset.durationMs);
    gl.uniform2f(this.#uniform("u_radius"), ...preset.radius);
    gl.uniform2f(this.#uniform("u_vx"), ...preset.vx);
    gl.uniform2f(this.#uniform("u_vy"), ...preset.vy);
    this.#uploadColors();
  }

  /** Cached per program, so drawing a frame allocates nothing. */
  #uniform(name: string) {
    if (!this.#program) return null;
    let location = this.#locations.get(name);
    if (location === undefined) {
      location = this.#gl.getUniformLocation(this.#program, name);
      this.#locations.set(name, location);
    }
    return location;
  }

  #uploadColors() {
    if (!this.#program || this.#lost) return;
    const colors = this.#colors.slice(0, MAX_COLORS);
    const packed = new Float32Array(MAX_COLORS * 4);
    colors.forEach((color, index) => packed.set(toRgba(color), index * 4));
    this.#gl.uniform4fv(this.#uniform("u_colors"), packed);
    this.#gl.uniform1i(this.#uniform("u_colorCount"), Math.max(1, colors.length));
  }

  #uploadField() {
    if (!this.#program || this.#lost) return;
    const gl = this.#gl;
    const { height, pixelRatio, width } = this.#size;
    gl.viewport(0, 0, this.#canvas.width, this.#canvas.height);
    gl.uniform1ui(this.#uniform("u_seed"), Math.floor(Math.random() * UINT32_RANGE));
    gl.uniform2f(this.#uniform("u_size"), width, height);
    gl.uniform1f(this.#uniform("u_pixelRatio"), pixelRatio);
  }

  #restart() {
    frames.cancel(this.#frameId);
    this.#frameId = 0;
    this.#render();
  }

  readonly #render = () => {
    this.#frameId = 0;
    if (!this.#program || this.#lost) return;
    const gl = this.#gl;
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Unsigned wrap after ~49 days only restarts every particle's lifetime once.
    gl.uniform1ui(this.#uniform("u_time"), Math.floor(performance.now() - this.#epoch) >>> 0);
    gl.drawArrays(gl.POINTS, 0, this.#count);
    if (this.#moving) this.#frameId = frames.request(this.#render);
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
    this.#uploadField();
    this.#restart();
  };
}
