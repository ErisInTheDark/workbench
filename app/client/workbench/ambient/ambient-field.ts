/*
 * Exports:
 * - AmbientView: a scene's box in CSS pixels.
 * - AmbientSchemeValue: one value for dark pages and one for light pages.
 * - AmbientReadability: how a field scene calms toward the page background so text over it stays readable.
 * - AmbientFieldBake: layers a field scene paints once into textures, which its main pass reads every frame.
 * - AmbientFieldSprites: shapes a field scene builds once on the CPU and draws over its main pass, moved by the GPU.
 * - AmbientFieldScene: a registry entry drawing a full-screen noise shader, with optional bakes, sprites and uniforms
 *   worked out from the view.
 * - glslConstants: GLSL `const float` declarations for named tuning values a scene's TypeScript also reads.
 * - fieldSources: a field scene's shader sources for each of its passes.
 * - createFieldProgram: drive a field scene's linked passes, one canvas pixel per CSS pixel.
 */
import { AmbientUniforms, toRgba, type AmbientPasses, type AmbientShaderSources } from "./ambient-gl";
import { AmbientBakePass, AmbientSpritePass, MAX_BAKE_LAYERS, type AmbientBakeLayer } from "./ambient-passes";
import type { AmbientCanvasSize, AmbientProgram } from "./ambient-scenes";

export type AmbientView = { height: number; width: number };
export type AmbientSchemeValue = { dark: number; light: number };

export type AmbientReadability = {
  /** An even veil toward the page background, 0..1. */
  veil: AmbientSchemeValue;
  /** A stronger veil behind the centre column: full strength across `width` CSS pixels, fading out to the screen edges. */
  band: { strength: AmbientSchemeValue; width: number } | null;
};

export type AmbientFieldBake = {
  /** Each layer's area in CSS pixels; layers repaint whenever the view or colours change. */
  layers(view: AmbientView): readonly AmbientBakeLayer[];
  /**
   * GLSL after `common`: declares `vec4 bake(vec2 px, vec2 area, int layer)`, the premultiplied colour at px (CSS pixels
   * from the texture's first row) of a layer `area` big. The main pass reads it back with `baked(layer, px)`.
   */
  fragment: string;
};

export type AmbientFieldSprites = {
  /** Per-instance attributes in buffer order; the vertex shader sees each as `in`. */
  attributes: readonly (readonly [name: string, size: 1 | 2 | 3 | 4])[];
  /** Instances for a view, back to front, each instance's attribute values in order; `seed` (0..1) picks the layout. */
  build(view: AmbientView, seed: number): Float32Array;
  /** GLSL after `common`: varyings and `void main()`, placing corner `spriteCorner()` with `clipAt(px)`. */
  vertex: string;
  /** GLSL after `common`: varyings and `vec4 sprite(vec2 px, vec2 view, float t)`, straight colour and coverage. */
  fragment: string;
};

export type AmbientFieldScene = {
  kind: "field";
  /** Theme variables every pass reads as `u_colors[1..]`; `u_colors[0]` is always `--bg`, the veil colour. */
  colorVars: readonly string[];
  readability: AmbientReadability;
  /** Scene seconds per real second; 1 when unset. */
  speed?: number;
  /** Baked layers show their pixels crisply as they slide, instead of blending between them. */
  crispBakes?: boolean;
  /** GLSL every pass shares after the prelude: palette, light and wind helpers. */
  common?: string;
  bake?: AmbientFieldBake;
  /** GLSL after `common`: declares `vec3 scene(vec2 px, vec2 view, float t)`. */
  fragment: string;
  sprites?: AmbientFieldSprites;
  /** Float uniforms worked out from the view, set on every pass; the scene's own GLSL declares them. */
  viewUniforms?(view: AmbientView): Readonly<Record<string, number>>;
};

const MAX_COLORS = 10;
/** Shader time wraps here, keeping float seconds precise; scenes see one jump every few hours. */
const TIME_WRAP_SECONDS = 20_000;
/** Texels baked per drawn frame, so a repaint spreads over a few frames instead of stalling one. */
const BAKE_BUDGET = 160_000;
const FRAME_MS = 1000 / 60;

export function glslConstants(values: Readonly<Record<string, number>>): string {
  return Object.entries(values).map(([name, value]) => `const float ${name} = ${value.toFixed(4)};`).join("\n");
}

const FULLSCREEN_VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

/*
 * Uniforms, noise and colour helpers every stage shares; scenes work in CSS pixels with y down from the top edge.
 * u_scale is drawn pixels per CSS pixel: the canvas's, or 1 in a bake. u_seed shifts every hash, so each seed lays out
 * its own scene.
 */
const SHARED = `
precision highp float;
precision highp int;

uniform vec2 u_resolution;
uniform float u_scale;
uniform float u_seed;
uniform float u_time;
uniform float u_fade;
uniform vec3 u_colors[${MAX_COLORS}];

/* The scene's box in CSS pixels. */
vec2 viewSize() { return u_resolution / u_scale; }

float hash12(vec2 p) {
  p += u_seed * vec2(1.0, 1.618);
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  p += u_seed * vec2(1.0, 1.618);
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

/*
 * Whole cell i wrapped into 0..period-1. The half-cell offset keeps the division clear of exact multiples, where some
 * GPUs' mod() returns period instead of 0, so a tile's last cell would hash differently from its first and leave a seam.
 */
float wrapCell(float i, float period) { return i - period * floor((i + 0.5) / period); }
vec2 wrapCell(vec2 i, vec2 period) { return i - period * floor((i + 0.5) / period); }

/* Gradient noise in roughly 0..1, tiling every \`period\` lattice cells (pass a huge period for no tiling). */
float gnoiseP(vec2 p, vec2 period) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash22(wrapCell(i, period)) * 2.0 - 1.0, f);
  float b = dot(hash22(wrapCell(i + vec2(1.0, 0.0), period)) * 2.0 - 1.0, f - vec2(1.0, 0.0));
  float c = dot(hash22(wrapCell(i + vec2(0.0, 1.0), period)) * 2.0 - 1.0, f - vec2(0.0, 1.0));
  float d = dot(hash22(wrapCell(i + vec2(1.0, 1.0), period)) * 2.0 - 1.0, f - vec2(1.0, 1.0));
  return clamp(mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.2 + 0.5, 0.0, 1.0);
}

float gnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash22(i) * 2.0 - 1.0, f);
  float b = dot(hash22(i + vec2(1.0, 0.0)) * 2.0 - 1.0, f - vec2(1.0, 0.0));
  float c = dot(hash22(i + vec2(0.0, 1.0)) * 2.0 - 1.0, f - vec2(0.0, 1.0));
  float d = dot(hash22(i + vec2(1.0, 1.0)) * 2.0 - 1.0, f - vec2(1.0, 1.0));
  return clamp(mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.2 + 0.5, 0.0, 1.0);
}

const mat2 OCTAVE_TURN = mat2(0.8, 0.6, -0.6, 0.8);

float fbm(vec2 p, int octaves) {
  float sum = 0.0;
  float amp = 0.5;
  float norm = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= octaves) break;
    sum += amp * gnoise(p);
    norm += amp;
    p = OCTAVE_TURN * p * 2.03 + 17.1;
    amp *= 0.5;
  }
  return sum / norm;
}

/* fbm tiling every \`period\` cells of its first octave: octaves double exactly and never turn. */
float fbmP(vec2 p, vec2 period, int octaves) {
  float sum = 0.0;
  float amp = 0.5;
  float norm = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= octaves) break;
    sum += amp * gnoiseP(p, period);
    norm += amp;
    p = p * 2.0 + 17.1;
    period *= 2.0;
    amp *= 0.5;
  }
  return sum / norm;
}

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

/* Coverage of a shape from its signed distance in CSS pixels, antialiased over one drawn pixel. */
float cover(float d) { return clamp(0.5 - d * u_scale, 0.0, 1.0); }
`;

const FRAGMENT_ONLY = `
out vec4 outColor;

/*
 * Quantises a 0..1 field to steps with static noise dither. Each dot is the CSS pixel holding \`at\`, in the layer's own
 * space, so a drifting thing keeps its dots.
 */
float ditherAt(float v, float levels, vec2 at) {
  float steps = max(1.0, levels - 1.0);
  return clamp(floor(v * steps + hash12(floor(at))) / steps, 0.0, 1.0);
}

/* Dither pinned to the screen, for still layers. */
float dither(float v, float levels) { return ditherAt(v, levels, gl_FragCoord.xy / u_scale); }

/*
 * The readability veil over a finished colour: an even veil, plus a stronger band holding full strength across the centre
 * column and fading from there to the screen edges, each as strong as the scene sets for the current scheme, read from the
 * page background it fades toward. Linear, so blending veiled sprites over a veiled frame stays exact.
 */
vec3 veiled(vec3 color, vec2 px, vec2 view) {
  bool dark = luma(u_colors[0]) < 0.5;
  float middle = view.x * 0.5;
  float column = min(middle, BAND_WIDTH * 0.5);
  float inside = 1.0 - smoothstep(column, max(middle, column + 1.0), abs(px.x - middle));
  float veil = max(dark ? VEIL_DARK : VEIL_LIGHT, (dark ? BAND_DARK : BAND_LIGHT) * inside);
  return mix(color, u_colors[0], veil);
}

/* The fragment's CSS pixel, y down from the top edge. */
vec2 fragPx() { return vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y) / u_scale; }
`;

const VERTEX_ONLY = `
/* Corner of the current sprite quad, (0,0) to (1,1), for a four-vertex triangle strip. */
vec2 spriteCorner() { return vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)); }

/* Clip position of a CSS pixel. */
vec4 clipAt(vec2 px) {
  vec2 view = viewSize();
  return vec4(px.x / view.x * 2.0 - 1.0, 1.0 - px.y / view.y * 2.0, 0.0, 1.0);
}
`;

const BAKED_SAMPLERS = `
uniform sampler2D u_bake0;
uniform sampler2D u_bake1;
uniform sampler2D u_bake2;
uniform sampler2D u_bake3;
uniform vec2 u_bakeArea[${MAX_BAKE_LAYERS}];

/* A baked layer's premultiplied colour at px, in the same CSS pixels the bake painted; tiling layers wrap. */
vec4 baked(int layer, vec2 px) {
  vec2 uv = px / u_bakeArea[layer];
  if (layer == 0) return texture(u_bake0, uv);
  if (layer == 1) return texture(u_bake1, uv);
  if (layer == 2) return texture(u_bake2, uv);
  return texture(u_bake3, uv);
}
`;

const MAIN_FINISH = `
void main() {
  vec2 view = viewSize();
  vec2 px = fragPx();
  outColor = vec4(veiled(scene(px, view, u_time), px, view) * u_fade, u_fade);
}
`;

const BAKE_FINISH = `
uniform vec2 u_bakeTexels;
uniform vec2 u_bakeArea;
uniform int u_layer;

void main() {
  outColor = bake(gl_FragCoord.xy * (u_bakeArea / u_bakeTexels), u_bakeArea, u_layer);
}
`;

const SPRITE_FINISH = `
void main() {
  vec2 view = viewSize();
  vec2 px = fragPx();
  vec4 color = sprite(px, view, u_time);
  if (color.a <= 0.0) discard;
  float alpha = color.a * u_fade;
  outColor = vec4(veiled(color.rgb, px, view) * alpha, alpha);
}
`;

function readabilityConstants({ veil, band }: AmbientReadability): string {
  return glslConstants({
    VEIL_DARK: veil.dark,
    VEIL_LIGHT: veil.light,
    BAND_DARK: band?.strength.dark ?? 0,
    BAND_LIGHT: band?.strength.light ?? 0,
    BAND_WIDTH: band?.width ?? 0,
  });
}

export function fieldSources(scene: AmbientFieldScene): AmbientPasses<AmbientShaderSources> {
  const head = `#version 300 es\n${SHARED}`;
  const fragmentHead = `${head}\n${readabilityConstants(scene.readability)}\n${FRAGMENT_ONLY}\n${scene.common ?? ""}`;
  const fragment = (body: string, finish: string) => `${fragmentHead}\n${body}\n${finish}`;
  const { bake, sprites } = scene;
  const inputs = sprites?.attributes.map(([name, size]) => `in ${size === 1 ? "float" : `vec${size}`} ${name};`).join("\n");
  return {
    main: [FULLSCREEN_VERTEX, fragment(`${bake ? BAKED_SAMPLERS : ""}\n${scene.fragment}`, MAIN_FINISH)],
    ...bake && { bake: [FULLSCREEN_VERTEX, fragment(bake.fragment, BAKE_FINISH)] as const },
    ...sprites && {
      sprites: [
        `${head}\n${VERTEX_ONLY}\n${inputs}\n${scene.common ?? ""}\n${sprites.vertex}`,
        fragment(sprites.fragment, SPRITE_FINISH),
      ] as const,
    },
  };
}

/** How far apart seeds shift the scene's hashes: far enough that no two seeds share a layout. */
const SEED_SPAN = 997;

/*
 * One canvas pixel per CSS pixel: every layer draws on the CSS pixel grid, and its dither dots follow that grid as it
 * slides, at a fraction of a device-pixel canvas's cost.
 */
function backing(size: AmbientCanvasSize) {
  return { height: Math.max(1, Math.round(size.height)), width: Math.max(1, Math.round(size.width)) };
}

export function createFieldProgram(
  gl: WebGL2RenderingContext,
  programs: AmbientPasses<WebGLProgram>,
  scene: AmbientFieldScene,
  seed: number,
): AmbientProgram {
  const main = new AmbientUniforms(gl, programs.main);
  const bakeUniforms = programs.bake ? new AmbientUniforms(gl, programs.bake) : null;
  const spriteUniforms = programs.sprites ? new AmbientUniforms(gl, programs.sprites) : null;
  const passes = [
    [programs.main, main] as const,
    ...programs.bake && bakeUniforms ? [[programs.bake, bakeUniforms] as const] : [],
    ...programs.sprites && spriteUniforms ? [[programs.sprites, spriteUniforms] as const] : [],
  ];
  const bakes = scene.bake && programs.bake && bakeUniforms ? new AmbientBakePass(gl, programs.bake, bakeUniforms) : null;
  const sprites = scene.sprites && programs.sprites ? new AmbientSpritePass(gl, programs.sprites, scene.sprites.attributes) : null;
  const speed = scene.speed ?? 1;
  let view: AmbientView | null = null;
  let pixels = { height: 1, width: 1 };

  /** The canvas draws in canvas pixels; the bake draws in CSS pixels. */
  const applyView = () => {
    if (!view) return;
    const derived = Object.entries(scene.viewUniforms?.(view) ?? {});
    for (const [program, uniforms] of passes) {
      const baking = program === programs.bake;
      gl.useProgram(program);
      gl.uniform2f(uniforms.get("u_resolution"), baking ? view.width : pixels.width, baking ? view.height : pixels.height);
      gl.uniform1f(uniforms.get("u_scale"), baking ? 1 : pixels.width / Math.max(1, view.width));
      for (const [name, value] of derived) gl.uniform1f(uniforms.get(name), value);
    }
  };
  // A repaint can take seconds on big layers, so it only runs when something the bake reads changed: its layers, the
  // colours, and the view uniforms its compiled program actually uses (the driver drops the rest).
  const bakeReads = (name: string) => bakeUniforms?.get(name) != null;
  let colorKey = "";
  let paintedKey = "";
  const repaint = () => {
    if (!view || !bakes || !scene.bake) return;
    const layers = scene.bake.layers(view);
    const derived = Object.entries(scene.viewUniforms?.(view) ?? {}).filter(([name]) => bakeReads(name));
    const key = JSON.stringify([layers, colorKey, derived, bakeReads("u_resolution") ? view : null]);
    if (key === paintedKey) return;
    paintedKey = key;
    bakes.request(layers, scene.crispBakes ?? false);
  };

  for (const [program, uniforms] of passes) {
    gl.useProgram(program);
    gl.uniform1f(uniforms.get("u_seed"), seed * SEED_SPAN);
  }
  gl.useProgram(programs.main);
  for (let unit = 0; unit < MAX_BAKE_LAYERS; unit++) gl.uniform1i(main.get(`u_bake${unit}`), unit);
  gl.disable(gl.BLEND);

  return {
    frameMs: FRAME_MS,
    backing,
    resize(size) {
      pixels = backing(size);
      view = { height: size.height, width: size.width };
      applyView();
      repaint();
      if (sprites && scene.sprites) sprites.upload(scene.sprites.build(view, seed));
    },
    setColors(colors) {
      const packed = new Float32Array(MAX_COLORS * 3);
      colors.slice(0, MAX_COLORS).forEach((color, index) => packed.set(toRgba(color).slice(0, 3), index * 3));
      for (const [program, uniforms] of passes) {
        gl.useProgram(program);
        gl.uniform3fv(uniforms.get("u_colors"), packed);
      }
      colorKey = colors.join("|");
      repaint();
    },
    draw(elapsedMs, fade) {
      if (bakes) {
        bakes.step(BAKE_BUDGET);
        gl.viewport(0, 0, pixels.width, pixels.height);
        if (!bakes.ready) return "preparing";
      }
      const seconds = (elapsedMs / 1000 * speed) % TIME_WRAP_SECONDS;
      gl.useProgram(programs.main);
      bakes?.bind(main);
      gl.uniform1f(main.get("u_time"), seconds);
      gl.uniform1f(main.get("u_fade"), fade);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (sprites && programs.sprites && spriteUniforms) {
        gl.useProgram(programs.sprites);
        gl.uniform1f(spriteUniforms.get("u_time"), seconds);
        gl.uniform1f(spriteUniforms.get("u_fade"), fade);
        sprites.draw();
      }
      return bakes?.busy ? "refreshing" : "done";
    },
  };
}
