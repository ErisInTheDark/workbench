/*
 * Exports:
 * - default SPACE_SCENE: dithered nebula clouds, three star layers, two layers of planets of several kinds with rings
 *   and moons, and asteroid fields, each layer drifting past at its own depth, coloured from the theme palette turned
 *   across the whole colour wheel.
 *   Everything but the stars grows with the screen. The two nebula layers are baked once into seamless tiles that each
 *   frame only slides along. Planets and asteroids blend from their own pixel grids, so they slide smoothly with their
 *   dither dots.
 */
import { glslConstants, type AmbientFieldScene, type AmbientView } from "../ambient-field";

/* Nebula tiles, far then near: tile size in CSS pixels at world size 1, and noise cells across it. */
const NEBULA_TILES = [{ size: 1560, cells: 3 }, { size: 1200, cells: 4 }] as const;

/** A 1080p screen's diagonal: world size 1 there, before SIZE scales it. */
const REFERENCE_DIAGONAL = Math.hypot(1920, 1080);
const SIZE = 0.85;

/** How much bigger nebulae, planets, moons, asteroids and every layer's drift are than at the reference; stars keep their size. */
function worldSize(view: AmbientView) {
  return Math.hypot(view.width, view.height) / REFERENCE_DIAGONAL * SIZE;
}

/*
 * The look: colourfulness of the palette, how far round the colour wheel hues turn (0..1), nebula amount and contrast
 * against empty space, star, giant planet, smaller planet and asteroid amounts (0..1), planet size, and dither steps
 * for nebulae and bodies (fewer dither harder).
 */
const TUNING = {
  COLOURFULNESS: 0.95, HUE_VARIETY: 0.8, NEBULA_AMOUNT: 1, NEBULA_CONTRAST: 1.25,
  STAR_AMOUNT: 0.5, GIANT_AMOUNT: 0.5, PLANET_AMOUNT: 0.1, ROCK_AMOUNT: 0.2, PLANET_SIZE: 1.3,
  NEBULA_STEPS: 4, BODY_STEPS: 7,
};

const SPACE_SCENE: AmbientFieldScene = {
  kind: "field",
  colorVars: [
    "--ambient-deep", "--ambient-nebula-a", "--ambient-nebula-b", "--ambient-nebula-c",
    "--ambient-star", "--ambient-body-light", "--ambient-body-shade",
  ],
  readability: { veil: { dark: 0.56, light: 0.56 }, band: null },
  viewUniforms: view => ({ u_world: worldSize(view) }),
  common: /* glsl */ `
/* World size: nebulae, planets, moons and asteroids, and every layer's drift, grow with the screen; stars keep their size. */
uniform float u_world;

${glslConstants(TUNING)}

/* A palette colour pushed away from grey by the colourfulness. */
vec3 vivid(vec3 c) { return clamp(mix(vec3(luma(c)), c, COLOURFULNESS), 0.0, 1.0); }

#define DEEP vivid(u_colors[1])
#define NEBULA_A vivid(u_colors[2])
#define NEBULA_B vivid(u_colors[3])
#define NEBULA_C vivid(u_colors[4])
#define STAR vivid(u_colors[5])
#define BODY_LIGHT vivid(u_colors[6])
#define BODY_SHADE vivid(u_colors[7])

/* OKLab from a display colour and back, so turning a hue keeps how light the colour looks. */
vec3 toOklab(vec3 c) {
  vec3 rgb = pow(max(c, 0.0), vec3(2.2));
  vec3 lms = pow(vec3(
    dot(rgb, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
    dot(rgb, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
    dot(rgb, vec3(0.0883024619, 0.2817188376, 0.6299787005))), vec3(1.0 / 3.0));
  return vec3(
    dot(lms, vec3(0.2104542553, 0.7936177850, -0.0040720468)),
    dot(lms, vec3(1.9779984951, -2.4285922050, 0.4505937099)),
    dot(lms, vec3(0.0259040371, 0.7827717662, -0.8086757660)));
}

vec3 fromOklab(vec3 lab) {
  vec3 lms = vec3(
    dot(lab, vec3(1.0, 0.3963377774, 0.2158037573)),
    dot(lab, vec3(1.0, -0.1055613458, -0.0638541728)),
    dot(lab, vec3(1.0, -0.0894841775, -1.2914855480)));
  lms = lms * lms * lms;
  vec3 rgb = vec3(
    dot(lms, vec3(4.0767416621, -3.3077115913, 0.2309699292)),
    dot(lms, vec3(-1.2684380046, 2.6097574011, -0.3413193965)),
    dot(lms, vec3(-0.0041960863, -0.7034186147, 1.7076147010)));
  return pow(clamp(rgb, 0.0, 1.0), vec3(1.0 / 2.2));
}

/* An OKLab colour turned \`turns\` round the colour wheel, its colour strength scaled by \`chroma\`. */
vec3 turnLab(vec3 lab, float turns, float chroma) {
  float a = turns * 6.2831853;
  return vec3(lab.x, mat2(cos(a), sin(a), -sin(a), cos(a)) * lab.yz * chroma);
}

vec3 shiftHue(vec3 c, float turns, float chroma) { return fromOklab(turnLab(toOklab(c), turns, chroma)); }

/* Dithers in a layer's own space (\`at\` moves with whatever is drawn there), nebulae and bodies each in their own steps. */
float qNebula(float v, vec2 at) { return ditherAt(v, NEBULA_STEPS, at); }
float qBody(float v, vec2 at) { return ditherAt(v, BODY_STEPS, at); }
`,
  bake: {
    layers: view => NEBULA_TILES.map(tile => {
      const size = tile.size * worldSize(view);
      return { width: size, height: size, repeat: "xy" };
    }),
    fragment: /* glsl */ `
const float NEBULA_CELLS[2] = float[2](${NEBULA_TILES.map(tile => tile.cells.toFixed(1)).join(", ")});

/* Domain-warped nebula density, tiling with its layer. */
float nebulaField(vec2 p, vec2 period) {
  vec2 warp = vec2(fbmP(p, period, 4), fbmP(p + vec2(5.2, 1.3), period, 4));
  return fbmP(p + (warp - 0.5) * 2.4, period, 5);
}

/* How far a nebula's colours turn round the wheel at px: a slow field across the tile reaching every hue at full variety. */
float nebulaTurns(vec2 px, vec2 area, float offset) {
  return clamp((fbmP(px / area * 2.0 + offset, vec2(2.0), 3) - 0.5) * 2.6, -1.0, 1.0) * 0.5 * HUE_VARIETY;
}

/*
 * A nebula colour turned round the wheel, its lightness pushed away from the empty space behind it by the contrast;
 * colour strength follows lightness, so brighter clouds stay as saturated instead of greying.
 */
vec3 nebulaTone(vec3 c, float turns) {
  vec3 lab = toOklab(c);
  float lightness = max(0.0, mix(toOklab(DEEP).x, lab.x, NEBULA_CONTRAST));
  return fromOklab(vec3(lightness, turnLab(lab, turns, lightness / max(lab.x, 0.05)).yz));
}

/* A nebula layer over clear space, premultiplied: tinted clouds, and on the far layer brighter cores. */
vec4 bake(vec2 px, vec2 area, int layer) {
  vec2 period = vec2(NEBULA_CELLS[layer]);
  vec2 cell = px / area * period;
  float hue = fbmP(px / area + 31.0, vec2(1.0), 3);
  if (layer == 0) {
    float far = smoothstep(0.62 - 0.24 * NEBULA_AMOUNT, 0.96, nebulaField(cell, period));
    float turns = nebulaTurns(px, area, 17.0);
    vec3 tint = nebulaTone(mix(NEBULA_A, NEBULA_B, smoothstep(0.32, 0.68, hue)), turns);
    vec3 core = nebulaTone(NEBULA_C, turns);
    float a1 = qNebula(far, px) * 0.8;
    float a2 = qNebula(smoothstep(0.5, 1.0, far), px + 3.0) * 0.45;
    return vec4(tint * a1 * (1.0 - a2) + core * a2, 1.0 - (1.0 - a1) * (1.0 - a2));
  }
  float near = smoothstep(0.66 - 0.2 * NEBULA_AMOUNT, 0.98, nebulaField(cell + 13.7, period));
  vec3 tint = nebulaTone(mix(NEBULA_B, NEBULA_C, hue), nebulaTurns(px, area, 43.0));
  float a = qNebula(near * 0.7, px) * 0.5;
  return vec4(tint * a, a);
}
`,
  },
  fragment: /* glsl */ `
/* Light comes from the upper left (y grows downward). */
const vec3 LIGHT = vec3(-0.55, -0.45, 0.7);

/* Everything drifts down and to the right. */
const vec2 DRIFT = normalize(vec2(1.0, 0.42));

/* Bodies drawn on their own grids: a planet with its moon, or a rock. */
const int SYSTEM = 0;
const int ROCK = 1;

/* A layer's own space at px: \`speed\` CSS pixels a second at world size 1, faster on bigger worlds so depth order holds. */
vec2 layer(vec2 px, float speed, float t) { return px + DRIFT * t * speed * u_world; }

vec3 over(vec3 col, vec4 layer) { return col * (1.0 - layer.a) + layer.rgb; }

/* Premultiplied colour and coverage with one more coat painted on top. */
vec4 coat(vec4 under, vec3 color, float a) { return vec4(color * a + under.rgb * (1.0 - a), a + under.a * (1.0 - a)); }

/* A star layer, premultiplied: one star or none per cell, twinkling. */
vec4 stars(vec2 px, float cell, float speed, float chance, float size, float t) {
  vec2 p = layer(px, speed, t) / cell;
  vec2 id = floor(p);
  float h = hash12(id + cell);
  if (h > chance) return vec4(0.0);
  vec2 pos = 0.15 + 0.7 * hash22(id + 7.3);
  float d = length(fract(p) - pos) * cell;
  float r = size * (0.5 + hash12(id + 3.1));
  float twinkle = 0.6 + 0.4 * sin(t * (0.4 + 1.6 * hash12(id + 9.0)) + h * 40.0);
  float core = smoothstep(r + 0.7, r - 0.3, d);
  float glow = exp(-d / (r * 2.6)) * 0.3;
  float shine = clamp((core + glow) * twinkle, 0.0, 1.0);
  if (shine < 0.004) return vec4(0.0);
  // Stars range from blue-white to warm orange.
  float warmth = hash12(id + 5.5) < 0.5 ? -0.1 : 0.36;
  return vec4(shiftHue(STAR, warmth * HUE_VARIETY, 1.0 + 3.0 * HUE_VARIETY * hash12(id + 6.6)) * shine, shine);
}

/* A lit sphere's colour for a point at d from its centre, radius r; its dither dot is the body's pixel at \`at\`. */
vec3 sphere(vec2 d, float r, vec3 tone, float grain, vec2 at) {
  vec2 nd = d / r;
  vec3 n = vec3(nd, sqrt(max(0.0, 1.0 - dot(nd, nd))));
  float diffuse = clamp(dot(n, normalize(LIGHT)), 0.0, 1.0);
  return mix(BODY_SHADE, tone, qBody(clamp(diffuse * (0.7 + 0.5 * grain), 0.0, 1.0), at));
}

/* A body's own colour: a palette tint turned to a hue of its own. */
vec3 albedo(vec2 id) {
  float pick = hash12(id + 3.0);
  vec3 tint = pick < 0.33 ? NEBULA_A : pick < 0.66 ? NEBULA_B : NEBULA_C;
  return shiftHue(mix(tint, BODY_LIGHT, 0.55), (hash12(id + 17.0) - 0.5) * HUE_VARIETY, 1.0);
}

/* Planet kinds, each with its own surface. */
const int GAS = 0;
const int ROCKY = 1;
const int ICE = 2;
const int TERRAN = 3;
const int LAVA = 4;

/* A planet's radius before world and planet size scale it: giants are over 110, smaller worlds under 90. */
float baseRadius(float r) { return r / (u_world * PLANET_SIZE); }

/* A planet's kind; giants are mostly gas, small worlds mostly solid. */
int planetKind(vec2 id, float r) {
  float giant = smoothstep(90.0, 220.0, baseRadius(r));
  float h = hash12(id + 71.0);
  if (h < 0.2 + 0.55 * giant) return GAS;
  h = hash12(id + 72.0);
  return h < 0.3 - 0.2 * giant ? ROCKY : h < 0.55 ? ICE : h < 0.8 ? TERRAN : LAVA;
}

/*
 * Crater light at p (cells of one crater at most): only the youngest crater over a point shows, so a new impact cuts
 * cleanly through older ones. Inside, the wall facing the light is lit and the near wall shadowed; rims catch light on
 * their sunward side. Mostly small craters, a few big.
 */
float craterLight(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 best = vec2(9.0);
  float youngest = -1.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 cellId = i + g;
      if (hash12(cellId + 8.0) < 0.3) continue;
      vec2 offset = (f - g - hash22(cellId)) / mix(0.12, 0.5, pow(hash12(cellId + 4.0), 3.0));
      float age = hash12(cellId + 9.0);
      if (length(offset) < 1.3 && age > youngest) { youngest = age; best = offset; }
    }
  }
  float l = length(best);
  if (l >= 1.3) return 0.0;
  float toward = dot(best / max(l, 1e-4), normalize(LIGHT.xy));
  float wall = (1.0 - smoothstep(0.8, 0.95, l)) * smoothstep(0.25, 0.8, l);
  float rim = smoothstep(0.85, 1.0, l) * (1.0 - smoothstep(1.0, 1.3, l));
  return -toward * wall * 0.5 + (toward * 0.4 + 0.15) * rim - (1.0 - smoothstep(0.0, 0.5, l)) * 0.08;
}

/* A planet's surface colour at nd (its disc, -1..1), and a grain for its shading. */
vec3 surfaceOf(int kind, vec2 nd, vec2 id, float t, out float grain) {
  vec3 tone = albedo(id);
  vec2 spin = vec2(hash12(id) * 10.0 + t * 0.004, hash12(id + 1.0) * 10.0);
  if (kind == GAS) {
    grain = fbm(vec2(nd.x * 1.2, nd.y * 5.0) + spin, 4);
    vec3 banded = mix(tone, shiftHue(tone, 0.12 * HUE_VARIETY, 1.2), smoothstep(0.42, 0.62, grain));
    // Some giants carry a great storm.
    vec2 storm = (nd - (hash22(id + 2.0) - 0.5) * vec2(0.9, 0.8)) / vec2(0.32, 0.15);
    float eye = hash12(id + 29.0) < 0.45 ? 1.0 - smoothstep(0.6, 1.0, length(storm)) : 0.0;
    return mix(banded, mix(tone, BODY_LIGHT, 0.45), eye * 0.8);
  }
  if (kind == ROCKY) {
    grain = fbm(nd * 3.0 + spin, 4);
    // Craters live on the sphere, so they squash toward the limb.
    float z = sqrt(max(0.0, 1.0 - dot(nd, nd)));
    vec2 sphereAt = vec2(atan(nd.x, z), asin(clamp(nd.y, -1.0, 1.0)));
    float light = craterLight(sphereAt * 2.6 + spin);
    return clamp(mix(tone, BODY_SHADE, 0.3) * (0.85 + 0.3 * grain) * (1.0 + light), 0.0, 1.0);
  }
  if (kind == ICE) {
    grain = fbm(nd * 2.5 + spin, 4);
    float crack = 1.0 - smoothstep(0.0, 0.035, abs(fbm(nd * 4.0 + spin + 5.0, 4) - 0.5));
    return mix(mix(tone, BODY_LIGHT, 0.65), mix(tone, BODY_SHADE, 0.2), crack * 0.6);
  }
  if (kind == TERRAN) {
    grain = fbm(nd * 2.2 + spin, 5);
    vec3 sea = shiftHue(mix(tone, BODY_SHADE, 0.35), 0.5 * HUE_VARIETY, 1.1);
    vec3 land = mix(sea, mix(tone, BODY_LIGHT, 0.2), smoothstep(0.5, 0.54, grain));
    return mix(land, BODY_LIGHT, smoothstep(0.74, 0.82, abs(nd.y) + (grain - 0.5) * 0.2));
  }
  grain = fbm(nd * 3.0 + spin, 4);
  float seam = 1.0 - smoothstep(0.0, 0.05, abs(fbm(nd * 3.5 + spin + 9.0, 4) - 0.5));
  return mix(mix(BODY_SHADE, tone, 0.35), shiftHue(mix(tone, BODY_LIGHT, 0.5), 0.08, 1.4), seam * 0.75);
}

/*
 * A planet at d from its centre (params: radius, ring angle, ring openness or 0 for none, kind), premultiplied: back of
 * its ring, globe, haze, front of its ring.
 */
vec4 planetAt(vec2 d, vec4 params, vec2 id, float t) {
  float r = params.x;
  int kind = int(params.w + 0.5);
  vec3 tone = albedo(id);
  vec3 ringTone = mix(tone, BODY_LIGHT, 0.4);
  vec2 rd = mat2(cos(params.y), -sin(params.y), sin(params.y), cos(params.y)) * d;
  float rl = params.z > 0.0 ? length(vec2(rd.x, rd.y / params.z)) / r : 0.0;
  float ring = params.z > 0.0
    ? smoothstep(1.32, 1.4, rl) * smoothstep(2.15, 2.02, rl) * (0.45 + 0.55 * gnoise(vec2(rl * 12.0, id.x)))
    : 0.0;
  vec4 body = vec4(0.0);
  if (rd.y < 0.0) body = coat(body, ringTone, qBody(ring * 0.7, d));
  float l = length(d) / r;
  if (l < 1.0) {
    float grain;
    vec3 surface = surfaceOf(kind, d / r, id, t, grain);
    body = coat(body, sphere(d, r, surface, grain, d), smoothstep(1.0, 1.0 - 1.5 / r, l));
  }
  float air = kind == ROCKY || kind == LAVA ? 0.06 : kind == TERRAN ? 0.28 : 0.18;
  body = coat(body, kind == TERRAN ? mix(tone, BODY_LIGHT, 0.5) : tone, exp(-max(0.0, l - 1.0) * 14.0) * air * step(1.0, l));
  if (rd.y >= 0.0) body = coat(body, ringTone, qBody(ring * 0.7, d));
  return body;
}

/* A moon of radius mr at m from its centre. */
vec4 moonAt(vec2 m, float mr, vec2 id) {
  float l = length(m);
  if (l > mr + 1.0) return vec4(0.0);
  vec3 tone = mix(BODY_LIGHT, albedo(id + 41.0), 0.3);
  return vec4(sphere(m, mr, tone, gnoise(m / mr * 2.0 + id), m), 1.0) * smoothstep(mr, mr - 1.0, l);
}

/* A tumbling rock at d from its centre (params: radius, spin): its outline and grain turn with it, its light stays. */
vec4 rockAt(vec2 d, vec4 params, vec2 id) {
  float r = params.x;
  vec2 turned = mat2(cos(params.y), -sin(params.y), sin(params.y), cos(params.y)) * d;
  float angle = atan(turned.y, turned.x);
  float edge = r * (0.75 + 0.35 * gnoise(vec2(cos(angle), sin(angle)) * 1.3 + id));
  float l = length(d);
  if (l > edge + 1.0) return vec4(0.0);
  vec3 rock = sphere(d * r / edge, r, mix(BODY_LIGHT, BODY_SHADE, 0.35), gnoise(turned / r * 1.7 + id), d);
  return vec4(rock, 1.0) * smoothstep(edge + 0.8, edge - 0.4, l);
}

vec4 systemAt(vec2 d, vec4 look, vec2 id, float t);

vec4 bodyAt(int kind, vec2 d, vec4 params, vec2 id, float t) {
  if (kind == SYSTEM) return systemAt(d, params, id, t);
  return rockAt(d, params, id);
}

/*
 * A body blended from its own pixel grid, centred on it: the four nearest grid pixels mix by distance, so it slides
 * smoothly while its dither dots move with it. One call site keeps the compiled shader small: every body's code is
 * inlined wherever it is drawn.
 */
vec4 onOwnGrid(int kind, vec2 d, vec4 params, vec2 id, float t) {
  vec2 cell = d - 0.5;
  vec2 base = floor(cell);
  vec2 f = cell - base;
  vec4 sum = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    vec2 corner = vec2(float(i & 1), float(i >> 1));
    vec2 weight = mix(1.0 - f, f, corner);
    sum += bodyAt(kind, base + corner + 0.5, params, id, t) * weight.x * weight.y;
  }
  return sum;
}

/*
 * Planet layers back to front: a few slow giants, then a busier layer of smaller worlds, both far slower than the rocks
 * (18). Per layer: cell size, speed, radius range as parts of a cell; each layer's amount sets its chance of a planet
 * per cell.
 */
const float PLANET_CELL[2] = float[2](1700.0, 620.0);
const float PLANET_SPEED[2] = float[2](3.4, 5.0);
const vec2 PLANET_SIZES[2] = vec2[2](vec2(0.08, 0.26), vec2(0.03, 0.14));
/* Keeps each layer's hashes apart. */
const float LAYER_KEY = 7919.0;

/* How far a planet of radius r reaches from its centre: rings 2.15 r, moon orbit 2.68 r, plus its pixels' blend. */
float planetReach(float r) { return r * 2.7 + 2.0; }

/*
 * The planet of cell id: its centre in the cell (xy, 0..1) and radius (z), or z 0 for an empty cell. Planets sit
 * anywhere in their cell and may reach into the cells around, up to where a moon would leave those cells.
 */
vec3 planetIn(vec2 id, int tier, float cell) {
  if (hash12(id + 91.7) > 0.6 * (tier == 0 ? GIANT_AMOUNT : PLANET_AMOUNT)) return vec3(0.0);
  vec2 sizes = PLANET_SIZES[tier];
  float r = min(mix(sizes.x, sizes.y, pow(hash12(id + 12.3), 1.8)) * PLANET_SIZE, 0.36) * cell;
  return vec3(hash22(id + 4.4), r);
}

/* A planet's look: radius, ring angle (any), ring openness (0 for none), kind. */
vec4 planetLook(vec2 id, float r) {
  int kind = planetKind(id, r);
  float ringChance = kind == GAS ? 0.55 : kind == ICE ? 0.4 : 0.12;
  float open = hash12(id + 55.0) < ringChance ? mix(0.08, 0.6, hash12(id + 56.0)) : 0.0;
  return vec4(r, hash12(id + 66.0) * 3.14159, open, float(kind));
}

/* A planet and its moon at d from the planet's centre, premultiplied; the moon passes behind on the far side of its orbit. */
vec4 systemAt(vec2 d, vec4 look, vec2 id, float t) {
  float r = look.x;
  float orbit = t * 0.05 + hash12(id + 8.0) * 6.283;
  float mr = r * mix(0.12, 0.28, hash12(id + 19.0));
  vec2 m = d - vec2(cos(orbit), sin(orbit) * 0.32) * r * 2.4;
  // Only the smaller worlds have moons.
  vec4 moon = baseRadius(r) < 110.0 && length(m) < mr + 1.0 ? moonAt(m, mr, id) : vec4(0.0);
  vec4 planet = length(d) < r * 2.2 + 1.0 ? planetAt(d, look, id, t) : vec4(0.0);
  bool behind = sin(orbit) < 0.0;
  vec4 front = behind ? planet : moon;
  return front + (behind ? moon : planet) * (1.0 - front.a);
}

vec3 planets(vec2 px, float t, vec3 col) {
  // The two frontmost planets reaching px, from either layer: its cell there and the eight around it. The front layer
  // always wins; within a layer a per-planet order decides.
  vec4 front = vec4(0.0, 0.0, 0.0, -1.0);
  vec4 back = front;
  vec2 frontD = vec2(0.0);
  vec2 backD = vec2(0.0);
  for (int tier = 0; tier < 2; tier++) {
    float cell = PLANET_CELL[tier] * u_world;
    vec2 p = layer(px, PLANET_SPEED[tier], t) / cell;
    vec2 home = floor(p);
    for (int i = 0; i < 9; i++) {
      vec2 at = home + vec2(float(i % 3 - 1), float(i / 3 - 1));
      vec2 id = at + float(tier) * LAYER_KEY;
      vec3 planet = planetIn(id, tier, cell);
      vec2 d = (p - at - planet.xy) * cell;
      if (planet.z <= 0.0 || length(d) > planetReach(planet.z)) continue;
      vec4 found = vec4(id, planet.z, float(tier) + 0.9 * hash12(id + 33.0));
      if (found.w > front.w) { back = front; backD = frontD; front = found; frontD = d; }
      else if (found.w > back.w) { back = found; backD = d; }
    }
  }
  // Back then front, from one call site, so the compiled shader holds the planet code once.
  for (int k = 0; k < 2; k++) {
    vec4 pick = k == 0 ? back : front;
    if (pick.z <= 0.0) continue;
    col = over(col, onOwnGrid(SYSTEM, k == 0 ? backD : frontD, planetLook(pick.xy, pick.z), pick.xy, t));
  }
  return col;
}

const float ROCK_CELL = 90.0;
const float ROCK_SPEED = 18.0;

/*
 * The rock of cell id: its centre in the cell (xy) and radius (z), or z 0 for none; belts crowd them together. Each sits
 * far enough in that it never crosses its cell, and its size, place and existence come from the cell alone, so nothing
 * is ever clipped.
 */
vec3 rockIn(vec2 id, float cell) {
  float belt = smoothstep(0.55, 0.75, gnoise((id + 0.5) * cell / (1600.0 * u_world) + 3.0));
  if (hash12(id + 21.0) > ROCK_AMOUNT * (0.03 + 0.5 * belt)) return vec3(0.0);
  // Specks to chunks, mostly small.
  float r = mix(1.5, 20.0, pow(hash12(id + 5.0), 3.0)) * u_world;
  float inset = min(0.5, (r * 1.2 + 2.0) / cell);
  return vec3(mix(vec2(inset), vec2(1.0 - inset), hash22(id + 4.4)), r);
}

vec3 asteroids(vec2 px, float t, vec3 col) {
  float cell = ROCK_CELL * u_world;
  vec2 p = layer(px, ROCK_SPEED, t) / cell;
  vec2 id = floor(p);
  vec3 rock = rockIn(id, cell);
  vec2 d = (fract(p) - rock.xy) * cell;
  if (rock.z <= 0.0 || length(d) > rock.z * 1.2 + 2.0) return col;
  float spin = t * (hash12(id + 6.0) - 0.5) * 0.8;
  return over(col, onOwnGrid(ROCK, d, vec4(rock.z, spin, 0.0, 0.0), id, t));
}

/*
 * Back to front, each layer faster than the ones behind: far stars, far nebula, middle stars, near nebula, then near
 * stars, which sit closer than any nebula but behind every planet, then the planets and asteroids.
 */
vec3 scene(vec2 px, vec2 view, float t) {
  vec3 col = DEEP;
  col = over(col, stars(px, 22.0, 0.6, 0.35 * STAR_AMOUNT, 0.45, t));
  col = over(col, baked(0, layer(px, 1.0, t)));
  col = over(col, stars(px, 48.0, 1.5, 0.3 * STAR_AMOUNT, 0.8, t));
  col = over(col, baked(1, layer(px, 2.8, t)));
  col = over(col, stars(px, 110.0, 3.1, 0.25 * STAR_AMOUNT, 1.2, t));
  col = planets(px, t, col);
  return asteroids(px, t, col);
}
`,
};

export default SPACE_SCENE;
