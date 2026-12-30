/*
 * Exports:
 * - default CLOUDS_SCENE: a painted sky over a mirror flat. A bank of soft cumulus sits on the horizon in three rows, the
 *   back row tallest, haziest and slowest, the front row low and fastest. Each row is baked once into a strip that tiles
 *   sideways, its clouds shaped by layered billow and grain noise and lit by marching toward the sun. Each frame only
 *   slides the strips along; the gently rippling mirror shows them upside down. A dark sky colour turns it to night,
 *   with stars and a moon.
 */
import { glslConstants, type AmbientFieldScene } from "../ambient-field";

/*
 * Cloud rows back to front: cloud spacing and tower height as parts of the horizon's height, drift speed, how often a
 * small cloud dips the bank, haze, and clouds per tiling strip.
 */
const ROWS = [
  { width: 0.62, tall: 0.42, speed: 1.5, dips: 0.08, haze: 0.4, count: 5 },
  { width: 0.48, tall: 0.22, speed: 4, dips: 0.3, haze: 0.18, count: 6 },
  { width: 0.4, tall: 0.08, speed: 9, dips: 0.45, haze: 0, count: 7 },
] as const;

const rowTable = (name: string, key: keyof (typeof ROWS)[number]) =>
  `const float ${name}[3] = float[3](${ROWS.map(row => row[key].toFixed(3)).join(", ")});`;

/** Horizon height as a part of the view, how much every row's width and height scale, detail 0..1, and dither steps. */
const TUNING = { HORIZON: 0.8, CLOUD_SIZE: 2.75, DETAIL: 0.55, DITHER_STEPS: 13 } as const;

const CLOUDS_SCENE: AmbientFieldScene = {
  kind: "field",
  colorVars: [
    "--ambient-zenith", "--ambient-horizon", "--ambient-cloud-lit", "--ambient-cloud-shade",
    "--ambient-ground", "--ambient-glow", "--ambient-star",
  ],
  readability: { veil: { dark: 0.58, light: 0 }, band: { strength: { dark: 0.4, light: 0.4 }, width: 1000 } },
  speed: 0.55,
  crispBakes: true,
  common: /* glsl */ `
#define ZENITH u_colors[1]
#define HAZE u_colors[2]
#define CLOUD_LIT u_colors[3]
#define CLOUD_SHADE u_colors[4]
#define GROUND u_colors[5]
#define GLOW u_colors[6]
#define STAR u_colors[7]

${glslConstants(TUNING)}
${rowTable("ROW_WIDTH", "width")}
${rowTable("ROW_TALL", "tall")}
${rowTable("ROW_SPEED", "speed")}
${rowTable("ROW_DIPS", "dips")}
${rowTable("ROW_HAZE", "haze")}
${rowTable("ROW_COUNT", "count")}
`,
  bake: {
    layers(view) {
      const horizonY = view.height * TUNING.HORIZON;
      return ROWS.map(row => {
        const width = Math.max(8, horizonY * row.width * TUNING.CLOUD_SIZE);
        return { width: width * row.count, height: horizonY * row.tall * TUNING.CLOUD_SIZE * 1.2 + width * 0.55, repeat: "x" } as const;
      });
    },
    fragment: /* glsl */ `
/* Sunlight (or moonlight) from the upper right and toward the viewer: x right, y up, z toward the viewer. */
const vec3 LIGHT = vec3(0.4199, 0.7798, 0.4599);

/* One row's strip: cloud cell width, tower height, how often a cloud is small, seed, clouds per strip, strip width. */
struct Row { float W; float tall; float dips; float seed; float count; float across; };

/*
 * The cloud keyed \`key\`: its sideways jitter (roll.x) and size. Clouds are wider than their cells, so the bank never
 * breaks into an empty stretch; a few small clouds dip it.
 */
vec3 cloudRoll(float key, Row row) { return vec3(hash22(vec2(key, row.seed)), hash12(vec2(key, row.seed + 7.0))); }
float cloudSize(vec3 roll, Row row) { return roll.z < row.dips ? mix(0.45, 0.62, roll.y) : mix(0.7, 1.15, roll.y); }

/* A noise lattice of about \`size\` CSS pixels per cell that tiles the strip: (cell size, cells across). */
vec2 lattice(Row row, float size) {
  float cells = max(1.0, floor(row.across / size + 0.5));
  return vec2(row.across / cells, cells);
}

/* Cellular noise tiling every \`period\` cells: distance, in cells, to the nearest of one hashed point per cell. */
float cellsP(vec2 p, vec2 period) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float nearest = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 r = g + hash22(wrapCell(i + g, period)) - f;
      nearest = min(nearest, dot(r, r));
    }
  }
  return sqrt(nearest);
}

/*
 * How deep p lies inside a row's cloud bank, in CSS pixels (negative outside): each cloud a tall middle dome between two
 * lower ones, one cloud per W wide cell, keyed by cell modulo count so the strip tiles.
 */
float envelope(vec2 p, Row row) {
  float id = floor(p.x / row.W);
  float depth = -1e5;
  for (int i = -1; i <= 1; i++) {
    float k = id + float(i);
    float key = wrapCell(k, row.count);
    vec3 roll = cloudRoll(key, row);
    float scale = cloudSize(roll, row);
    float cx = (k + 0.5 + (roll.x - 0.5) * 0.3) * row.W;
    float peak = (row.tall + row.W * 0.15) * scale;
    for (int j = 0; j < 3; j++) {
      vec2 h = hash22(vec2(key * 3.0 + float(j), row.seed + 21.0));
      float centre = cx + ((float(j) - 1.0) * 0.27 + (h.x - 0.5) * 0.12) * row.W * scale;
      vec2 radius = vec2(row.W * scale * (j == 1 ? 0.3 : 0.21) * mix(0.85, 1.15, h.y), peak * (j == 1 ? 1.0 : mix(0.4, 0.7, h.y)));
      depth = max(depth, (1.0 - length((p - vec2(centre, 0.0)) / radius)) * min(radius.x, radius.y));
    }
  }
  return depth;
}

/*
 * Cloud density at p (x along the strip, y up from the horizon): the bank's depth (one unit per fifth of a cloud width)
 * plus noise layers: big round billows bulging the outline, smaller buds (more with detail) and a little grain. Cut
 * flat at the horizon.
 */
float density(vec2 p, Row row) {
  if (p.y < 0.0) return -1.0;
  vec2 big = lattice(row, row.W * 0.16);
  vec2 bud = lattice(row, row.W * 0.065);
  vec2 fine = lattice(row, row.W * 0.03);
  float billow = cellsP(p / big.x + row.seed, vec2(big.y, 1e4));
  float budding = cellsP(p / bud.x + row.seed * 2.0, vec2(bud.y, 1e4));
  float grain = fbmP(p / fine.x, vec2(fine.y, 1e4), 2);
  float d = envelope(p, row) / (row.W * 0.2)
    + (0.35 - billow * billow) * 0.9
    + (0.35 - budding * budding) * 0.5 * (0.3 + 0.7 * DETAIL)
    + (grain - 0.5) * 0.12;
  return min(d, p.y / (row.W * 0.015));
}

/* How much light reaches p through the cloud: a short march toward the light summing density. */
float transmittance(vec2 p, Row row) {
  vec2 toward = normalize(LIGHT.xy);
  float stride = row.W * 0.03;
  float optical = 0.0;
  for (int i = 1; i <= 8; i++) optical += clamp(density(p + toward * stride * float(i), row), 0.0, 1.5);
  return exp(-optical * 0.8);
}

/* One strip of a row, premultiplied: soft clouds with light shining through their thin edges. */
vec4 bake(vec2 px, vec2 area, int layer) {
  float W = area.x / ROW_COUNT[layer];
  Row row = Row(W, W * ROW_TALL[layer] / ROW_WIDTH[layer], ROW_DIPS[layer], float(layer) + 1.0, ROW_COUNT[layer], area.x);
  // A gentle brush warp keeps the outlines painterly.
  vec2 brushCells = lattice(row, W * 0.07);
  vec2 period = vec2(brushCells.y, 1e4);
  vec2 bp = px / brushCells.x + row.seed * 3.0;
  vec2 q = px + (vec2(fbmP(bp, period, 2), fbmP(bp + vec2(0.0, 5.0), period, 2)) - 0.5) * W * 0.025;
  float d = density(q, row);
  vec2 slope = vec2(dFdx(d), dFdy(d));
  float coverage = smoothstep(-0.05, 0.5, d);
  if (coverage <= 0.0) return vec4(0.0);
  // Fine detail shades the surface rather than fraying the outline.
  vec2 fine = lattice(row, W * 0.02);
  float grain = (fbmP(q / fine.x + 5.0, vec2(fine.y, 1e4), 3) - 0.5) * 0.3 * DETAIL;
  float lit = (0.18 + 0.82 * transmittance(q, row)) * mix(0.68, 1.0, smoothstep(0.0, W * 0.14, q.y)) + grain;
  float facing = max(dot(-normalize(slope + 1e-6), normalize(LIGHT.xy)), 0.0);
  float thin = 1.0 - smoothstep(0.0, 0.6, d);
  float tone = smoothstep(0.0, 1.0, lit) + thin * 0.35 * max(facing, 0.2);
  vec3 cloud = mix(CLOUD_SHADE, CLOUD_LIT, ditherAt(clamp(tone, 0.0, 1.0), DITHER_STEPS, px));
  return vec4(mix(cloud, HAZE, ROW_HAZE[layer]) * coverage, coverage);
}
`,
  },
  fragment: /* glsl */ `
float night() { return 1.0 - smoothstep(0.08, 0.3, luma(ZENITH)); }

/* A baked cloud row over col, slid along with time; dy is height above the horizon. */
vec3 overRow(vec3 col, int row, float x, float dy, float t) {
  if (dy >= u_bakeArea[row].y) return col;
  vec4 cloud = baked(row, vec2(x + t * ROW_SPEED[row], dy));
  return col * (1.0 - cloud.a) + cloud.rgb;
}

vec3 sky(float x, float dy, vec2 view, float t, float horizonY) {
  float rise = clamp(dy / max(horizonY, 1.0), 0.0, 1.0);
  vec3 col = mix(HAZE, ZENITH, dither(pow(rise, 0.55), DITHER_STEPS * 3.0));
  float dark = night();

  vec2 glowAt = vec2(view.x * 0.74, horizonY * 0.8);
  float gd = length(vec2(x, dy) - glowAt);
  col = mix(col, GLOW, exp(-gd / mix(260.0, 80.0, dark)) * mix(0.35, 0.45, dark));
  col = mix(col, GLOW, smoothstep(21.0, 19.5, gd) * dark * 0.9);

  if (dark > 0.01) {
    vec2 p = vec2(x, dy) / 34.0;
    vec2 id = floor(p);
    float h = hash12(id);
    float d = length(fract(p) - (0.1 + 0.8 * hash22(id + 3.0))) * 34.0;
    float star = smoothstep(1.3, 0.2, d) * (0.55 + 0.45 * sin(t * 1.7 + h * 50.0)) * step(h, 0.4);
    col = mix(col, STAR, star * dark * smoothstep(0.35, 0.7, rise) * smoothstep(30.0, 60.0, gd));
  }

  for (int i = 0; i < 3; i++) col = overRow(col, i, x, dy, t);
  return col;
}

vec3 scene(vec2 px, vec2 view, float t) {
  float horizonY = view.y * HORIZON;
  float below = px.y - horizonY;
  float x = px.x;
  float dy = abs(below);
  float ground = 0.0;
  if (below > 0.0) {
    // Ripples waver the reflection, more toward the viewer.
    vec2 r = vec2(x / 40.0, below / 5.0 - t * 0.35);
    x += (gnoise(r) - 0.5) * below * 0.05;
    dy += (gnoise(r + 9.0) - 0.5) * below * 0.03;
    ground = 0.1 + 0.18 * clamp(below / max(view.y - horizonY, 1.0), 0.0, 1.0);
  }
  vec3 col = mix(sky(x, max(dy, 0.0), view, t, horizonY), GROUND, ground);
  // The far shore: a thin bright line where sky meets mirror.
  return mix(col, mix(HAZE, CLOUD_LIT, 0.5), exp(-abs(below) / 3.0) * 0.45);
}
`,
};

export default CLOUDS_SCENE;
