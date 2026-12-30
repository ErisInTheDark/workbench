/*
 * Exports:
 * - default FOREST_SCENE: looking up into a misty forest, painted from one colour ramp (deep shade, foliage, sunlight,
 *   glowing mist) so every part shares the same light. Layers of distant trunks and canopy dissolve into mist toward
 *   the sun, baked once and gently swayed; nearer trees, undergrowth, framing foliage and motes are sprites
 *   (FOREST_SPRITES) the wind moves every frame. Light shafts fall from the sun and the edges sink into shade.
 */
import { glslConstants, type AmbientFieldScene } from "../ambient-field";
import FOREST_SPRITES, { FOREST_TUNING } from "./forest-sprites";

const FOREST_SCENE: AmbientFieldScene = {
  kind: "field",
  colorVars: [
    "--ambient-shadow", "--ambient-mid", "--ambient-light", "--ambient-glow", "--ambient-moss", "--ambient-firefly",
  ],
  readability: { veil: { dark: 0.52, light: 0.14 }, band: { strength: { dark: 0, light: 0.64 }, width: 1000 } },
  common: /* glsl */ `
${glslConstants({ ...FOREST_TUNING, DITHER_STEPS: 6 })}

#define SHADOW u_colors[1]
#define MID u_colors[2]
#define LIT u_colors[3]
#define GLOW u_colors[4]
#define MOSS u_colors[5]
#define FIREFLY u_colors[6]

/* The scene's one colour ramp: 0 deep shade, 0.4 foliage, 0.75 sunlit, 1 glowing mist. */
vec3 ramp(float v) {
  v = clamp(v, 0.0, 1.0);
  if (v < 0.4) return mix(SHADOW, MID, v / 0.4);
  if (v < 0.75) return mix(MID, LIT, (v - 0.4) / 0.35);
  return mix(LIT, GLOW, (v - 0.75) / 0.25);
}

float night() { return 1.0 - smoothstep(0.5, 0.8, luma(GLOW)); }

vec2 rot(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
}

/* Wind at a point: a slow swell, plus gusts that travel across the scene. */
float wind(vec2 p, float t) {
  float swell = 0.5 * sin(t * 0.37 + p.x * 0.0011) + 0.25 * sin(t * 0.83 + 1.7);
  float gusts = gnoise(vec2(p.x * 0.0016 - t * 0.22, p.y * 0.0009 + t * 0.05)) - 0.5;
  return (swell + gusts * 1.6) * WIND;
}

/* Looking up at about 45 degrees: trunks converge on a point far above the view. */
vec2 vanishing(vec2 view) { return vec2(view.x * 0.5, -view.y * 1.1); }

vec2 sun(vec2 view) { return vec2(view.x * 0.62, view.y * 0.16); }

/* How much light reaches a point: 1 at the sun, fading across the scene. */
float glowAt(vec2 p, vec2 view) { return exp(-length(p - sun(view)) / (view.y * 0.7)); }

/* The mist's ramp value at a point, brightest toward the sun. */
float mistAt(vec2 px, vec2 view) { return 0.7 + 0.3 * glowAt(px, view); }

/* A ramp value seen through haze (0 clear, 1 lost in the mist value). */
vec3 hazed(float v, float haze, float mist) { return ramp(mix(v, mist, clamp(haze, 0.0, 1.0))); }

/* The edges sinking into shade, framing a brighter middle; every pass ends with it. */
vec3 frame(vec3 col, vec2 px, vec2 view) {
  vec2 edge = (px / view - 0.5) * vec2(1.1, 1.0);
  return mix(col, SHADOW, smoothstep(0.35, 0.85, length(edge)) * FRAME * 0.55);
}
`,
  bake: {
    layers: view => [{ width: view.width, height: view.height, repeat: "none" }],
    fragment: /* glsl */ `
/*
 * One distant layer (0 farthest .. 3): trunks converging up toward the vanishing point under a leafy canopy mass,
 * dissolving into the mist; nearer layers are wider, darker and come lower.
 */
vec3 farLayer(vec3 col, vec2 px, vec2 view, float layer, float mist) {
  float depth = (layer + 1.0) / 5.0;
  float haze = clamp(mix(0.92, 0.5, depth) * mix(0.55, 1.1, MIST), 0.0, 1.0);
  vec2 v = vanishing(view);
  float rise = clamp((view.y - px.y) / view.y, 0.0, 1.0);
  float run = px.y - v.y;
  float a = (px.x - v.x) / run;
  float cell = mix(45.0, 130.0, depth) / (view.y - v.y);
  float id = floor(a / cell);
  float side = sign(sun(view).x - px.x);
  for (int i = -1; i <= 1; i++) {
    float k = id + float(i);
    vec2 h = hash22(vec2(k, layer * 17.0 + 3.0));
    if (h.y > 0.8) continue;
    float centre = (k + 0.5 + (h.x - 0.5) * 0.6) * cell;
    float w = cell * mix(0.05, 0.14, hash12(vec2(k, layer + 9.0)));
    float coverage = cover((abs(a - centre) - w) * run);
    if (coverage <= 0.0) continue;
    float across = clamp((a - centre) / w, -1.0, 1.0);
    col = mix(col, hazed(mix(0.08, 0.3, 0.5 + across * side * 0.5), haze, mist), coverage);
  }
  float scale = mix(110.0, 240.0, depth);
  float mass = fbm(px / scale + layer * 13.7, 3) + (rise - mix(0.55, 0.4, depth)) * 0.9 + (CANOPY - 0.5) * 0.3;
  float fringe = (gnoise(px / mix(5.0, 9.0, depth) + layer * 5.0) - 0.5) * 0.12;
  float leafy = smoothstep(0.55, 0.575, mass + fringe);
  float tone = 0.26 + 0.25 * glowAt(px, view) + (gnoise(px / (scale * 0.3) + layer) - 0.5) * 0.12;
  return mix(col, hazed(tone, haze, mist), leafy);
}

/* The misty depths behind the near trees, y down from the top like the screen. */
vec4 bake(vec2 px, vec2 area, int layer) {
  float mist = mistAt(px, area);
  vec3 col = ramp(dither(mist, DITHER_STEPS * 2.0));
  for (int i = 0; i < 3; i++) col = farLayer(col, px, area, float(i) * 1.5, mist);
  return vec4(col, 1.0);
}
`,
  },
  fragment: /* glsl */ `
/* Shafts of light falling from the sun. */
vec3 rays(vec3 col, vec2 px, vec2 view, float t) {
  vec2 d = px - sun(view);
  float beams = pow(gnoise(vec2(atan(d.y, d.x) * 9.0, t * 0.03)), 2.5) * exp(-length(d) / (view.y * 1.1));
  beams *= smoothstep(0.0, view.y * 0.15, d.y);
  return mix(col, GLOW, beams * 0.45 * (1.0 - 0.6 * night()));
}

vec3 scene(vec2 px, vec2 view, float t) {
  // The distant layers sway together, more toward their tops.
  float rise = clamp(1.0 - px.y / view.y, 0.0, 1.0);
  vec3 col = baked(0, px + vec2(wind(vec2(px.x * 0.3, 0.0), t) * 4.0 * rise * rise, 0.0)).rgb;
  return frame(rays(col, px, view, t), px, view);
}
`,
  sprites: FOREST_SPRITES,
};

export default FOREST_SCENE;
