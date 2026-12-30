/*
 * Exports:
 * - AmbientParticlePreset: how one particle theme looks and moves (sparkles or snow).
 * - AmbientParticleScene: a registry entry drawing particles with a preset.
 * - PARTICLE_SOURCES: the particle vertex and fragment shader sources.
 * - createParticleProgram: drive a linked particle program for a preset at a density, one point per particle in one call.
 */
import { AmbientUniforms, toRgba } from "./ambient-gl";
import type { AmbientCanvasDensity, AmbientCanvasSize, AmbientProgram } from "./ambient-scenes";

/** `base + span * random`, drawn per particle. */
type Spread = readonly [base: number, span: number];

export type AmbientParticlePreset = {
  /** Theme colours are the theme's accent, text and selection ahead of `colors`; preset colours are `colors` alone. */
  colorSource: "theme" | "preset";
  colors: readonly string[];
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

export type AmbientParticleScene = { kind: "particles"; preset: AmbientParticlePreset };

/** How densely and brightly particles fill a box; previews are small, so they need far more per area to read. */
type AmbientDensity = {
  countScale: number;
  maxCount: number | null;
  minCount: number | null;
  opacityScale: number;
  /** Small boxes wrap drift vertically so particles stay visible for their whole life. */
  wrap: boolean;
};

/* The backdrop sits under the whole app, so its particles stay faint. */
const AMBIENT_DENSITIES: Record<AmbientCanvasDensity, AmbientDensity> = {
  backdrop: { countScale: 1, maxCount: null, minCount: null, opacityScale: 0.7, wrap: false },
  preview: { countScale: 5.5, maxCount: 60, minCount: 12, opacityScale: 2.2, wrap: true },
};

const MAX_COLORS = 6;
const UINT32_RANGE = 2 ** 32;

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
uniform float u_fade;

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
  float alpha = (over + under * (1.0 - over)) * u_fade;
  if (alpha <= 0.0) discard;
  outColor = vec4(v_color.rgb * alpha, alpha);
}
`;

function getParticleCount(width: number, height: number, preset: AmbientParticlePreset, density: AmbientDensity) {
  const count = Math.floor((width * height * density.countScale) / preset.countDivisor);
  return Math.min(density.maxCount ?? preset.maxCount, Math.max(density.minCount ?? preset.minCount, count));
}

export const PARTICLE_SOURCES: readonly [vertex: string, fragment: string] = [VERTEX_SHADER, FRAGMENT_SHADER];

export function createParticleProgram(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  preset: AmbientParticlePreset,
  densityName: AmbientCanvasDensity,
): AmbientProgram {
  const density = AMBIENT_DENSITIES[densityName];
  const uniforms = new AmbientUniforms(gl, program);
  let count = 0;

  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.uniform1i(uniforms.get("u_sparkle"), preset.draw === "sparkle" ? 1 : 0);
  gl.uniform1i(uniforms.get("u_wrap"), density.wrap ? 1 : 0);
  gl.uniform1f(uniforms.get("u_opacityScale"), density.opacityScale);
  gl.uniform1f(uniforms.get("u_brightAbove"), preset.brightAbove);
  gl.uniform2f(uniforms.get("u_brightOpacity"), ...preset.brightOpacity);
  gl.uniform2f(uniforms.get("u_dimOpacity"), ...preset.dimOpacity);
  gl.uniform2f(uniforms.get("u_durationMs"), ...preset.durationMs);
  gl.uniform2f(uniforms.get("u_radius"), ...preset.radius);
  gl.uniform2f(uniforms.get("u_vx"), ...preset.vx);
  gl.uniform2f(uniforms.get("u_vy"), ...preset.vy);

  return {
    frameMs: 0,
    backing: (size: AmbientCanvasSize) => ({
      height: Math.floor(size.height * size.pixelRatio),
      width: Math.floor(size.width * size.pixelRatio),
    }),
    resize(size) {
      count = getParticleCount(size.width, size.height, preset, density);
      gl.uniform1ui(uniforms.get("u_seed"), Math.floor(Math.random() * UINT32_RANGE));
      gl.uniform2f(uniforms.get("u_size"), size.width, size.height);
      gl.uniform1f(uniforms.get("u_pixelRatio"), size.pixelRatio);
    },
    setColors(colors) {
      const used = colors.slice(0, MAX_COLORS);
      const packed = new Float32Array(MAX_COLORS * 4);
      used.forEach((color, index) => packed.set(toRgba(color), index * 4));
      gl.uniform4fv(uniforms.get("u_colors"), packed);
      gl.uniform1i(uniforms.get("u_colorCount"), Math.max(1, used.length));
    },
    draw(elapsedMs, fade) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uniforms.get("u_fade"), fade);
      // Unsigned wrap after ~49 days only restarts every particle's lifetime once.
      gl.uniform1ui(uniforms.get("u_time"), Math.floor(elapsedMs) >>> 0);
      gl.drawArrays(gl.POINTS, 0, count);
      return "done";
    },
  };
}
