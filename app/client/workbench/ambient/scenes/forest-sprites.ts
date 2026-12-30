/*
 * Exports:
 * - FOREST_TUNING: the forest's look, shared by its sprite layout and its shaders.
 * - default FOREST_SPRITES: the forest's near layers, built once on the CPU as sprites: trees (bending, forking trunks
 *   with moss and ivy, curving branches and twigs, hanging vines, foliage clumps of single leaves shaded as round
 *   masses), undergrowth of arching ferns and bush mounds, dark framing boughs and edge foliage, and drifting motes.
 *   Each frame the GPU moves every vertex with the wind: trunks sway, branches and twigs swing about their joints, vines,
 *   fronds and boughs bend, leaves flutter. Its shaders read the forest scene's common GLSL (palette, wind, sun, frame).
 */
import type { AmbientFieldSprites, AmbientView } from "../ambient-field";

/** Wind and leaf flutter strength, then 0..1: leaf density, vines and moss, mist, framing foliage reach, undergrowth. */
export const FOREST_TUNING = { WIND: 0.3, FLUTTER: 0.45, CANOPY: 1, OVERGROWTH: 1, MIST: 1, FRAME: 0.8, UNDERGROWTH: 1 };

type Vec = readonly [number, number];

const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1]];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]];
const mul = (a: Vec, s: number): Vec => [a[0] * s, a[1] * s];
const length = (a: Vec) => Math.hypot(a[0], a[1]);
const unit = (a: Vec): Vec => mul(a, 1 / (length(a) || 1));
const lerp = (a: Vec, b: Vec, f: number): Vec => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
const rotate = (v: Vec, angle: number): Vec => {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [c * v[0] - s * v[1], s * v[0] + c * v[1]];
};
const mix = (a: number, b: number, f: number) => a + (b - a) * f;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const smoothstep = (from: number, to: number, v: number) => {
  const f = clamp((v - from) / (to - from), 0, 1);
  return f * f * (3 - 2 * f);
};

/** A stable 0..1 roll for a pair of keys, so every rebuild of one seed grows the same forest. */
function rand(a: number, b: number): number {
  let h = Math.imul(Math.round(a * 1013) | 0, 0x9e3779b1) ^ Math.imul(Math.round(b * 1009 + 7) | 0, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

const KIND_LIMB = 0;
const KIND_LEAF = 1;
const KIND_MOTE = 2;
const KIND_STEM = 3;

/** A joint a part swings about: rest position, radians of swing per unit of wind, and phase. */
type Pivot = readonly [x: number, y: number, amp: number, phase: number];
const NO_PIVOT: Pivot = [0, 0, 0, 0];

/*
 * How a part moves, innermost first: it bends toward bendSide (more toward its tip, f 0..1 at each end), turns about up
 * to two joints, then rides its trunk's sway along perp, which grows with height s (0..1) up the trunk.
 */
type Rig = {
  readonly bendSide: Vec;
  readonly fA: number;
  readonly fB: number;
  readonly bend: number;
  readonly bendPhase: number;
  readonly p1: Pivot;
  readonly p2: Pivot;
  readonly perp: Vec;
  readonly sA: number;
  readonly sB: number;
  /** Where the trunk feels the wind, and its sway in CSS pixels per unit of wind at the top. */
  readonly windAt: Vec;
  readonly sway: number;
  readonly flutter: number;
};

const STILL: Rig = {
  bendSide: [0, 0], fA: 0, fB: 0, bend: 0, bendPhase: 0, p1: NO_PIVOT, p2: NO_PIVOT,
  perp: [0, 0], sA: 0, sB: 0, windAt: [0, 0], sway: 0, flutter: 0,
};

/** Bark of one limb: which way its sunlit side faces, pale bark lift, moss, and how far up ivy climbs. */
type Bark = { side: number; bright: number; mossy: number; ivy: number };

class SpriteList {
  readonly #data: number[] = [];

  limb(a: Vec, b: Vec, ra: number, rb: number, along: number, seed: number, haze: number, bark: Bark, rig: Rig) {
    this.#push([a[0], a[1], b[0], b[1]], [ra, rb, along, seed], [KIND_LIMB, haze, 0, bark.mossy],
      [bark.side, bark.bright, bark.ivy], rig);
  }

  stem(a: Vec, b: Vec, r: number, tone: number, haze: number, rig: Rig) {
    this.#push([a[0], a[1], b[0], b[1]], [r, r, 0, 0], [KIND_STEM, haze, tone, 0], [0, 0, 0], rig);
  }

  /** A pointed leaf centred at c: half its length, width as a part of length, turn, tone, and moss tint. */
  leaf(c: Vec, half: number, ratio: number, angle: number, tone: number, haze: number, moss: number, seed: number, rig: Rig) {
    this.#push([c[0], c[1], 0, 0], [half, angle, ratio, seed], [KIND_LEAF, haze, tone, moss], [0, 0, 0], rig);
  }

  mote(home: Vec, size: number, seed: number) {
    this.#push([home[0], home[1], 0, 0], [size, seed, 0, 0], [KIND_MOTE, 0, 0, 0], [0, 0, 0], STILL);
  }

  toArray() { return new Float32Array(this.#data); }

  #push(ab: readonly number[], shape: readonly number[], look: readonly number[], bark: readonly number[], rig: Rig) {
    this.#data.push(...ab, ...shape, ...look, ...bark,
      rig.perp[0], rig.perp[1], rig.sA, rig.sB,
      rig.windAt[0], rig.windAt[1], rig.sway, rig.flutter,
      rig.bendSide[0], rig.bendSide[1], rig.fA, rig.fB,
      rig.bend, rig.bendPhase,
      ...rig.p1, ...rig.p2);
  }
}

type Forest = {
  /** Whole-number key every layout roll starts from. */
  seed: number;
  view: AmbientView;
  sun: Vec;
  vanish: Vec;
};

const glowAt = (forest: Forest, p: Vec) => Math.exp(-length(sub(p, forest.sun)) / (forest.view.height * 0.7));

/** How a clump's leaves are toned (ramp values): shade at its back, added light toward the sun, smallest leaf size and haze. */
type Foliage = { base: number; light: number; size: number; haze: number };

const MAX_CLUMP_LEAVES = 220;
/** A mote's quad half-width in mote sizes: room for its whole halo. */
const MOTE_REACH = 24;

/*
 * A clump of single leaves around c, radius R, its outline lobed and thinning to a ragged edge. Leaves are toned as
 * points on a sphere lit from the sun, edges toward the sun glowing through, and drawn shade first so the lit side
 * lies on top: the clump reads as a round mass.
 */
function clump(out: SpriteList, forest: Forest, c: Vec, R: number, angle: number, seed: number, foliage: Foliage, rig: Rig) {
  const fullness = 0.7 + 0.6 * FOREST_TUNING.CANOPY;
  const leafArea = Math.PI * R * R * 0.85 * fullness;
  // Big clumps grow bigger leaves rather than more of them, so the leaf count stays bounded on large screens.
  const size = Math.max(foliage.size, Math.sqrt(leafArea / MAX_CLUMP_LEAVES));
  const count = Math.round(leafArea / (size * size));
  const toSun = unit(sub(forest.sun, c));
  const lightLength = Math.hypot(toSun[0], toSun[1], 0.75);
  const backlit = glowAt(forest, c);
  const leaves: { key: number; at: Vec; size: number; angle: number; tone: number; seed: number }[] = [];
  for (let i = 0; i < count; i++) {
    const roll = (k: number) => rand(seed, i * 8 + k);
    const around = roll(1) * Math.PI * 2;
    const reach = Math.sqrt(roll(2));
    const lobe = 1 + (Math.sin(around * 3 + seed) * 0.6 + Math.sin(around * 7 + seed * 2.3) * 0.4) * 0.2;
    const thin = roll(3);
    if (thin > (1 - smoothstep(0.55, 1, reach)) * fullness) continue;
    const off = rotate([Math.cos(around) * reach * lobe, Math.sin(around) * reach * lobe * 0.82], angle);
    const depth = Math.sqrt(Math.max(0, 1 - reach * reach));
    const lambert = Math.max(0, (off[0] * toSun[0] + off[1] * toSun[1] + depth * 0.75) / lightLength);
    const rim = reach * Math.max(0, off[0] * toSun[0] + off[1] * toSun[1]);
    // Backlit: leaf edges toward the sun, and the thinnest leaves, glow.
    const tone = foliage.base + foliage.light * lambert + (roll(4) - 0.5) * 0.08
      + rim * (0.06 + 0.3 * backlit) + (thin < 0.1 ? 0.14 * backlit : 0);
    leaves.push({
      key: lambert + rim * 0.5,
      at: add(c, mul(off, R)),
      size: size * mix(0.75, 1.2, roll(5)),
      angle: Math.atan2(off[1], off[0]) + (roll(6) - 0.5) * 1.6,
      tone,
      seed: roll(7) * 100,
    });
  }
  leaves.sort((a, b) => a.key - b.key);
  for (const leaf of leaves) out.leaf(leaf.at, leaf.size * 0.95, 0.44, leaf.angle, leaf.tone, foliage.haze, 0, leaf.seed, rig);
}

/* A vine hanging from anchor along down, wavering, leaves on alternate sides; it swings more toward its end. */
function vine(out: SpriteList, anchor: Vec, down: Vec, reach: number, seed: number, depth: number, haze: number, rig: Rig) {
  const side: Vec = [-down[1], down[0]];
  const scale = mix(0.6, 1, depth);
  const at = (f: number) => add(add(anchor, mul(down, reach * f)), mul(side, Math.sin(reach * f * 0.07 + seed * 7) * 2.5 * f));
  const bent = (fA: number, fB: number): Rig => ({ ...rig, bendSide: side, fA, fB, bend: 1, bendPhase: seed, flutter: 0.35 });
  const SEGMENTS = 10;
  for (let i = 0; i < SEGMENTS; i++) {
    const f0 = i / SEGMENTS;
    const f1 = (i + 1) / SEGMENTS;
    out.stem(at(f0), at(f1), 0.8 * scale, 0.12, haze, bent(f0, f1));
  }
  const spacing = 7 * scale;
  const hangAngle = Math.atan2(down[1], down[0]);
  for (let k = 0; (k + 0.5) * spacing < reach; k++) {
    if (rand(seed, k + 200) > 0.85) continue;
    const f = (k + 0.5) * spacing / reach;
    const s = k % 2 === 0 ? 1 : -1;
    const c = add(at(f), mul(side, s * 2.8 * scale));
    out.leaf(c, 4 * scale * (1 - 0.5 * f), 0.53, hangAngle + s * 0.7, 0.36, haze, 0.35, seed + k, bent(f, f));
  }
}

/* One tree at depth (0.5 middle, 1 near), slot of count across the view: a ported, CPU-built twin of a shader tree. */
function tree(out: SpriteList, forest: Forest, depth: number, slot: number, count: number) {
  const { view } = forest;
  const seed = forest.seed + depth * 37 + slot * 5.3 + 0.5;
  const jitter = (rand(seed, 1) - 0.5) * 0.7;
  const base: Vec = [view.width * (0.5 + ((slot + 0.5 + jitter) / count - 0.5) * (1 + depth * 0.5)), view.height + 30];
  const axis = sub(forest.vanish, base);
  const dir = unit(axis);
  const perp: Vec = [-dir[1], dir[0]];
  const reach = length(axis) * mix(0.45, 0.75, rand(seed, 2));
  const haze = (1 - depth) * mix(0.3, 0.95, FOREST_TUNING.MIST);
  const bright = rand(seed, 6) > 0.72 ? 0.12 : 0;
  const bark: Bark = {
    side: clamp((forest.sun[0] - base[0]) / (view.width * 0.25), -1, 1),
    bright,
    mossy: clamp(rand(seed, 7) * FOREST_TUNING.OVERGROWTH * 1.5, 0, 1) * (1 - bright * 4),
    ivy: depth > 0.25 && rand(seed, 9) < FOREST_TUNING.OVERGROWTH * 0.8 ? reach * mix(0.2, 0.6, rand(seed, 10)) : 0,
  };
  const bare: Bark = { ...bark, ivy: 0 };
  const width = mix(8, 40, depth) * (0.7 + 0.6 * rand(seed, 3));
  const bend = reach * mix(0.05, 0.2, rand(seed, 8));
  const lean = (rand(seed, 4) - 0.5) * reach * 0.22;
  const top = add(base, mul(dir, reach));
  const trunkAt = (s: number): Vec => {
    const wobble = Math.sin(s * 3.1 + seed * 1.7) * 0.6 + Math.sin(s * 7.3 + seed * 4.1) * 0.4;
    return add(add(base, mul(dir, reach * s)), mul(perp, wobble * bend * s + lean * s * s));
  };
  const radiusAt = (s: number) => width * 0.5 * (1 - 0.68 * s);
  const onTrunk = (sA: number, sB: number): Rig => ({ ...STILL, perp, sA, sB, windAt: top, sway: mix(6, 16, depth), flutter: 0.3 });
  const foliage: Foliage = { base: 0.18, light: 0.3, size: mix(5, 11, depth), haze };

  const SEGMENTS = 8;
  let prev = base;
  let along = 0;
  for (let i = 1; i <= SEGMENTS; i++) {
    const s0 = (i - 1) / SEGMENTS;
    const s1 = i / SEGMENTS;
    const next = trunkAt(s1);
    out.limb(prev, next, radiusAt(s0), radiusAt(s1), along, seed, haze, bark, onTrunk(s0, s1));
    along += length(sub(next, prev));
    prev = next;
  }

  // Branches 0..3, then slot 4: the second leader of a forked trunk.
  const flip = rand(seed, 5) > 0.5 ? 1 : -1;
  const branches = 3 + Math.floor(rand(seed, 15) * 1.99);
  const forked = rand(seed, 11) > 0.6;
  for (let j = 0; j < 5; j++) {
    const leader = j === 4;
    if (leader ? !forked : j >= branches) continue;
    const hj = rand(seed, 10 + j);
    let s: number;
    let reachJ: number;
    let a0: number;
    let a1: number;
    let r0: number;
    if (leader) {
      s = mix(0.45, 0.7, rand(seed, 12));
      reachJ = reach * (1 - s);
      a0 = (rand(seed, 13) > 0.5 ? 1 : -1) * mix(0.25, 0.45, rand(seed, 14));
      a1 = a0 * 0.4;
      r0 = radiusAt(s) * 0.75;
    } else {
      s = mix(0.35, 0.95, (j + 0.2 + hj * 0.6) / branches);
      reachJ = reach * mix(0.2, 0.42, hj) * (1.2 - s * 0.6);
      let turn = (j % 2 === 0 ? 1 : -1) * flip;
      if (rand(seed, 40 + j) < 0.3) turn = -turn;
      a0 = turn * mix(0.45, 1.2, rand(seed, 20 + j));
      // Most branches curve back up toward the light; some droop.
      a1 = a0 - turn * (rand(seed, 30 + j) - 0.3) * 1.3;
      r0 = radiusAt(s) * mix(0.45, 0.7, hj);
    }
    const bseed = seed + j * 3.1;
    // The branch curves from a0 to a1 with a bow of its own, as four tapering pieces.
    const bow = (rand(bseed, 50) - 0.5) * 0.9;
    const headingAt = (f: number) => a0 + (a1 - a0) * f + bow * Math.sin(Math.PI * f);
    const BRANCH_SEGMENTS = 4;
    const points: Vec[] = [trunkAt(s)];
    for (let k = 0; k < BRANCH_SEGMENTS; k++) {
      const from = points[k] ?? points[0] ?? base;
      points.push(add(from, mul(rotate(dir, headingAt((k + 0.5) / BRANCH_SEGMENTS)), reachJ / BRANCH_SEGMENTS)));
    }
    const branchAt = (f: number) => {
      const at = clamp(f, 0, 1) * BRANCH_SEGMENTS;
      const k = Math.min(BRANCH_SEGMENTS - 1, Math.floor(at));
      return lerp(points[k] ?? base, points[k + 1] ?? base, at - k);
    };
    const start = branchAt(0);
    const mid = branchAt(0.5);
    const end = branchAt(1);
    const tipRadius = r0 * (leader ? 0.3 : 0.1);
    const radiusOn = (f: number) => mix(r0, tipRadius, Math.pow(f, 0.8));
    const inner: Rig = { ...onTrunk(s, s), p1: [start[0], start[1], 0.08 * (1 + depth), hj * 5] };
    const outer: Rig = { ...inner, p2: [mid[0], mid[1], 0.06 * (1 + depth), hj * 5 + 1.3] };
    if (!leader && rand(seed, 60 + j) < FOREST_TUNING.OVERGROWTH * 0.7) {
      const anchor = branchAt(0.38);
      vine(out, anchor, unit(sub(anchor, forest.vanish)), reachJ * mix(0.4, 0.9, hj), bseed, depth, haze, inner);
    }
    for (let k = 0; k < BRANCH_SEGMENTS; k++) {
      const f0 = k / BRANCH_SEGMENTS;
      const f1 = (k + 1) / BRANCH_SEGMENTS;
      out.limb(branchAt(f0), branchAt(f1), radiusOn(f0), radiusOn(f1), reachJ * f0, bseed, haze, bare, f0 < 0.5 ? inner : outer);
    }
    const twigs = [1, 2].map(k => {
      const hk = rand(bseed, 30 + k);
      const f = k === 1 ? 0.44 : 0.78;
      const from = branchAt(f);
      const angle = headingAt(f) + (k === 1 ? -1 : 1) * mix(0.35, 0.85, hk);
      const curl = (rand(bseed, 34 + k) - 0.5) * 0.8;
      const twigLength = reachJ * mix(0.3, 0.5, hk);
      const bend = add(from, mul(rotate(dir, angle), twigLength * 0.5));
      const tip = add(bend, mul(rotate(dir, angle + curl), twigLength * 0.5));
      const rig: Rig = k === 1 ? { ...inner, p2: [from[0], from[1], 0.1 * (1 + depth), hk * 5] } : outer;
      const twigBark = { ...bare, mossy: bark.mossy * 0.5 };
      out.limb(from, bend, radiusOn(f) * 0.5, radiusOn(f) * 0.28, 0, bseed + k, haze, twigBark, rig);
      out.limb(bend, tip, radiusOn(f) * 0.28, radiusOn(f) * 0.08, twigLength * 0.5, bseed + k, haze, twigBark, rig);
      return { tip, angle: angle + curl, twigLength, rig, k };
    });
    clump(out, forest, end, reachJ * (leader ? 0.35 : 0.5), headingAt(1) * 0.3, bseed, foliage, outer);
    for (const twig of twigs) {
      clump(out, forest, twig.tip, twig.twigLength * 0.95, twig.angle * 0.3, bseed + twig.k * 1.7, foliage, twig.rig);
    }
  }
  clump(out, forest, prev, reach * 0.3, 0, seed + 99, foliage, onTrunk(1, 1));
}

/*
 * A fern frond from root: its stalk leaves at angle (radians, screen space) and arches over under its own weight by
 * droop, leaflets in pairs shrinking toward the tip. It bends sideways in the wind, most at the tip.
 */
function frond(out: SpriteList, forest: Forest, root: Vec, reach: number, angle: number, droop: number, seed: number) {
  const SEGMENTS = 7;
  const lean = Math.cos(angle) >= 0 ? 1 : -1;
  const headingAt = (f: number) => angle + droop * f * f * lean;
  const points: Vec[] = [root];
  for (let i = 0; i < SEGMENTS; i++) {
    const heading = headingAt((i + 0.5) / SEGMENTS);
    points.push(add(points[i] ?? root, mul([Math.cos(heading), Math.sin(heading)], reach / SEGMENTS)));
  }
  const pointAt = (f: number) => {
    const at = f * SEGMENTS;
    const i = Math.min(SEGMENTS - 1, Math.floor(at));
    return lerp(points[i] ?? root, points[i + 1] ?? root, at - i);
  };
  const glow = glowAt(forest, pointAt(0.8));
  const sideways: Vec = [-Math.sin(angle), Math.cos(angle)];
  const bent = (fA: number, fB: number): Rig =>
    ({ ...STILL, bendSide: sideways, fA, fB, bend: reach / 90, bendPhase: seed, flutter: 0.15 });
  for (let i = 0; i < SEGMENTS; i++) {
    const f0 = i / SEGMENTS;
    const f1 = (i + 1) / SEGMENTS;
    out.stem(points[i] ?? root, points[i + 1] ?? root, mix(1.6, 0.5, f0), 0.2, 0, bent(f0, f1));
  }
  const pairs = Math.max(6, Math.round(reach / 9));
  for (let k = 0; k < pairs; k++) {
    const f = (k + 0.7) / (pairs + 0.5);
    const heading = headingAt(f);
    const leaflet = reach * 0.17 * Math.pow(1 - f, 0.7) * mix(0.8, 1.2, rand(seed, k));
    for (const s of [-1, 1]) {
      const turn = heading + s * mix(1.15, 0.7, f) * lean;
      const c = add(pointAt(f), mul([Math.cos(turn), Math.sin(turn)], leaflet * 0.5));
      const tone = 0.16 + 0.22 * f + (rand(seed, k * 2 + (s > 0 ? 1 : 0) + 50) - 0.5) * 0.08 + f * f * 0.3 * glow;
      out.leaf(c, leaflet * 0.5, 0.3, turn, tone, 0, 0.15, seed + k, bent(f, f));
    }
  }
}

/*
 * Ferns and bush mounds along the bottom edge. Where they grow tall drifts along the edge and swells toward the
 * corners, so the line is uneven; tall fronds stand behind short ones.
 */
function undergrowth(out: SpriteList, forest: Forest) {
  if (FOREST_TUNING.UNDERGROWTH <= 0) return;
  const { width: w, height: h } = forest.view;
  const key = forest.seed;
  const phases = [rand(key, 98) * Math.PI * 2, rand(key, 99) * Math.PI * 2];
  const swell = (x: number) => {
    const drift = 0.5 + 0.3 * Math.sin(x / w * 7.3 + phases[0]) + 0.2 * Math.sin(x / w * 17.9 + phases[1]);
    return clamp(drift + smoothstep(0.32, 0.5, Math.abs(x / w - 0.5)) * 0.5, 0.1, 1.3);
  };
  const mounds = Math.round(w / 170 * (0.5 + FOREST_TUNING.UNDERGROWTH));
  for (let i = 0; i < mounds; i++) {
    const x = ((i + rand(key + 91, i)) / mounds) * w * 1.1 - w * 0.05;
    const R = h * mix(0.05, 0.12, rand(key + 92, i)) * (0.5 + 0.7 * swell(x));
    clump(out, forest, [x, h + R * 0.3], R, 0, key + 300 + i * 7, { base: 0.1, light: 0.32, size: 9, haze: 0 },
      { ...STILL, p1: [x, h + R, 0.04, i], flutter: 0.3 });
  }
  const fronds = Array.from({ length: Math.round(w / 20 * (0.3 + FOREST_TUNING.UNDERGROWTH)) }, (_, i) => {
    const x = rand(key + 93, i) * w * 1.1 - w * 0.05;
    const reach = h * mix(0.05, 0.28, Math.pow(rand(key + 94, i), 1.4)) * swell(x);
    const outward = x < w * 0.5 ? -1 : 1;
    const lean = (rand(key + 95, i) < 0.75 ? outward : -outward) * mix(0.15, 1.1, rand(key + 96, i));
    return { x, reach, angle: -Math.PI / 2 + lean, droop: mix(0.5, 1.5, rand(key + 97, i)), seed: key + 500 + i * 13 };
  }).sort((a, b) => b.reach - a.reach);
  for (const fern of fronds) frond(out, forest, [fern.x, h + 6], fern.reach, fern.angle, fern.droop, fern.seed);
}

/*
 * A dark bough reaching in from off-screen at from toward to, sagging, with drooping side branches carrying sprays of
 * big leaves. It turns gently about its hidden base and bobs, most at its tip.
 */
function bough(out: SpriteList, forest: Forest, from: Vec, to: Vec, thickness: number, seed: number) {
  const span = length(sub(to, from));
  const sag = span * 0.16;
  const pointAt = (f: number) => add(lerp(from, to, f), [0, sag * Math.sin(Math.PI * f)]);
  const heading = unit(sub(to, from));
  const base: Rig = { ...STILL, p1: [from[0], from[1], 0.035, seed], bendSide: [0, 1], bend: span / 420, bendPhase: seed, flutter: 0.35 };
  const at = (fA: number, fB: number): Rig => ({ ...base, fA, fB });
  const bark: Bark = { side: from[0] < forest.sun[0] ? 1 : -1, bright: 0, mossy: FOREST_TUNING.OVERGROWTH * 0.8, ivy: 0 };
  const dark: Foliage = { base: 0.03, light: 0.22, size: mix(11, 15, rand(seed, 1)), haze: 0 };
  const SEGMENTS = 6;
  for (let i = 0; i < SEGMENTS; i++) {
    const f0 = i / SEGMENTS;
    const f1 = (i + 1) / SEGMENTS;
    out.limb(pointAt(f0), pointAt(f1), thickness * mix(1, 0.3, f0), thickness * mix(1, 0.3, f1), span * f0, seed, 0, bark, at(f0, f1));
  }
  const sprays: { tip: Vec; mid: Vec; reach: number; angle: number; rig: Rig }[] = [];
  const SIDE_BRANCHES = 6;
  for (let k = 0; k < SIDE_BRANCHES; k++) {
    const f = mix(0.2, 0.95, (k + rand(seed, 10 + k)) / SIDE_BRANCHES);
    const start = pointAt(f);
    // Side branches fan out either side and droop toward the ground.
    const turn = (k % 2 === 0 ? 1 : -1) * mix(0.4, 1, rand(seed, 20 + k));
    const direction = unit(add(rotate(heading, turn), [0, 0.5]));
    const reach = span * mix(0.16, 0.3, rand(seed, 30 + k));
    const tip = add(add(start, mul(direction, reach)), [0, reach * 0.15]);
    const rig: Rig = { ...at(f, f), p2: [start[0], start[1], 0.1, seed + k] };
    out.limb(start, tip, thickness * 0.35 * (1 - f * 0.5), thickness * 0.06, 0, seed + k, 0, bark, rig);
    sprays.push({ tip, mid: lerp(start, tip, 0.5), reach, angle: Math.atan2(direction[1], direction[0]), rig });
  }
  for (const [k, spray] of sprays.entries()) {
    clump(out, forest, spray.mid, spray.reach * 0.45, spray.angle, seed + k * 5.1, dark, spray.rig);
    clump(out, forest, spray.tip, spray.reach * mix(0.6, 0.85, rand(seed, 40 + k)), spray.angle, seed + k * 5.1 + 2, dark, spray.rig);
  }
  clump(out, forest, to, span * 0.2, Math.atan2(heading[1], heading[0]), seed + 77, dark, at(1, 1));
}

/*
 * Foliage closing in from the edges like a vignette: overlapping dark clumps walk the left, top and right edges with
 * no gaps, deepest at the top corners, thinner across the top (parting around the sun) and down the sides into the
 * undergrowth. A lighter, ragged fringe pokes out from behind their inner edge, and a bough reaches in from each top
 * corner. FRAME sets how far in the foliage reaches.
 */
function framing(out: SpriteList, forest: Forest) {
  const amount = FOREST_TUNING.FRAME;
  if (amount <= 0) return;
  const { width: w, height: h } = forest.view;
  const reach = Math.min(w, h) * mix(0.05, 0.32, amount);
  const depthAt = (p: Vec, top: boolean) => {
    const corner = 1 - Math.min(Math.hypot(p[0], p[1]), Math.hypot(w - p[0], p[1])) / (Math.min(w, h) * 0.9);
    const along = top ? 0.35 * smoothstep(0, w * 0.15, Math.abs(p[0] - forest.sun[0])) : mix(0.7, 0.35, p[1] / h);
    return clamp(Math.max(along, corner), 0, 1);
  };
  const edges: { from: Vec; to: Vec; inward: Vec; top: boolean }[] = [
    { from: [0, h * 0.95], to: [0, 0], inward: [1, 0], top: false },
    { from: [0, 0], to: [w, 0], inward: [0, 1], top: true },
    { from: [w, 0], to: [w, h * 0.95], inward: [-1, 0], top: false },
  ];
  const sway = (anchor: Vec, seed: number): Rig => ({ ...STILL, p1: [anchor[0], anchor[1], 0.025, seed], flutter: 0.3 });
  const masses: { at: Vec; R: number; seed: number; anchor: Vec }[] = [];
  const fringe: typeof masses = [];
  for (const [e, edge] of edges.entries()) {
    const span = length(sub(edge.to, edge.from));
    for (let s = 0, i = 0; s < span; i++) {
      const seed = forest.seed + 700 + e * 211 + i * 7;
      const at = lerp(edge.from, edge.to, s / span);
      const R = Math.max(12, reach * depthAt(at, edge.top) * mix(0.75, 1.1, rand(seed, 3)));
      const anchor = sub(at, mul(edge.inward, R * 1.5));
      masses.push({ at: add(at, mul(edge.inward, R * mix(-0.2, 0.25, rand(seed, 4)))), R, seed, anchor });
      if (rand(seed, 5) < 0.65) {
        fringe.push({ at: add(at, mul(edge.inward, R * mix(0.95, 1.2, rand(seed, 6)))), R: R * mix(0.3, 0.5, rand(seed, 7)), seed: seed + 3, anchor });
      }
      s += Math.max(14, R * 0.6);
    }
  }
  for (const leaves of fringe) {
    const foliage = { base: 0.08, light: 0.26, size: mix(8, 11, rand(leaves.seed, 2)), haze: 0 };
    clump(out, forest, leaves.at, leaves.R, rand(leaves.seed, 8) * Math.PI, leaves.seed, foliage, sway(leaves.anchor, leaves.seed));
  }
  for (const mass of masses) {
    const foliage = { base: 0.02, light: 0.16, size: mix(10, 14, rand(mass.seed, 2)), haze: 0 };
    clump(out, forest, mass.at, mass.R, rand(mass.seed, 8) * Math.PI, mass.seed, foliage, sway(mass.anchor, mass.seed));
  }
  bough(out, forest, [-w * 0.05, h * 0.03], [w * 0.26, h * 0.1], 14, forest.seed + 1201);
  bough(out, forest, [w * 1.05, -h * 0.01], [w * 0.76, h * 0.08], 12, forest.seed + 1307);
}

/* Motes drifting in the light by day, fireflies by night; the shader moves and pulses them. */
function motes(out: SpriteList, forest: Forest) {
  const CELL = 120;
  const { width: w, height: h } = forest.view;
  for (let y = 0; y * CELL < h; y++) {
    for (let x = 0; x * CELL < w; x++) {
      const key = forest.seed + x;
      const roll = rand(key + 4, y + 11);
      if (roll > 0.45) continue;
      out.mote([(x + 0.2 + 0.6 * rand(key, y)) * CELL, (y + 0.2 + 0.6 * rand(key + 3, y + 7)) * CELL], 3, roll);
    }
  }
}

function build(view: AmbientView, seed: number): Float32Array {
  const forest: Forest = {
    seed: Math.floor(seed * 100_000),
    view,
    sun: [view.width * 0.62, view.height * 0.16],
    vanish: [view.width * 0.5, -view.height * 1.1],
  };
  const out = new SpriteList();
  for (let i = 0; i < 3; i++) tree(out, forest, 0.5, i, 3);
  for (let i = 0; i < 2; i++) tree(out, forest, 1, i, 2);
  undergrowth(out, forest);
  framing(out, forest);
  motes(out, forest);
  return out.toArray();
}

const FOREST_SPRITES: AmbientFieldSprites = {
  // i_bark: sunlit side, pale bark lift, ivy length.
  attributes: [
    ["i_ab", 4], ["i_shape", 4], ["i_look", 4], ["i_bark", 3],
    ["i_trunk", 4], ["i_sway", 4], ["i_bend", 4], ["i_bendAmp", 2], ["i_p1", 4], ["i_p2", 4],
  ],
  build,
  vertex: /* glsl */ `
flat out vec4 v_seg;
flat out vec4 v_shape;
flat out vec4 v_look;
flat out vec3 v_bark;
out vec2 v_local;

/* Radians a part turns about a joint (xy, amp per unit of wind, phase): the wind there plus a small sway of its own. */
float swing(vec4 pivot, float t) {
  if (pivot.z == 0.0) return 0.0;
  return (wind(pivot.xy, t) + sin(t * (1.1 + fract(pivot.w)) + pivot.w * 7.0) * 0.25 * WIND) * pivot.z;
}

vec2 turn(vec2 p, vec4 pivot, float angle) { return pivot.xy + rot(p - pivot.xy, angle); }

/* A rest point moved by the part's rig: bent (f along it), turned about its joints, then carried by its trunk (s up it). */
vec2 pose(vec2 p, float s, float f, float a1, float a2, float sway, float bend) {
  p += i_bend.xy * bend * f * f;
  p = turn(p, i_p2, a2);
  p = turn(p, i_p1, a1);
  return p + i_trunk.xy * sway * s * s;
}

void main() {
  float t = u_time;
  float kind = i_look.x;
  float a1 = swing(i_p1, t);
  float a2 = swing(i_p2, t);
  float sway = wind(i_sway.xy, t) * i_sway.z;
  float bend = (wind(i_ab.xy, t) * 9.0 + sin(t * 1.4 + i_bendAmp.y * 3.0) * 2.5 * WIND) * i_bendAmp.x;
  vec2 corner = spriteCorner();
  v_shape = i_shape;
  v_look = i_look;
  v_bark = i_bark;
  v_seg = vec4(0.0);
  vec2 px;
  if (kind < 0.5 || kind > 2.5) {
    vec2 a = pose(i_ab.xy, i_trunk.z, i_bend.z, a1, a2, sway, bend);
    vec2 b = pose(i_ab.zw, i_trunk.w, i_bend.w, a1, a2, sway, bend);
    v_seg = vec4(a, b);
    vec2 axis = b - a;
    float span = length(axis);
    vec2 dir = span > 1e-3 ? axis / span : vec2(0.0, -1.0);
    float r = max(i_shape.x, i_shape.y) + 1.5 / u_scale;
    v_local = vec2(0.0);
    px = a - dir * r + dir * (span + 2.0 * r) * corner.x + vec2(-dir.y, dir.x) * r * (corner.y * 2.0 - 1.0);
  } else if (kind < 1.5) {
    vec2 c = pose(i_ab.xy, i_trunk.z, i_bend.z, a1, a2, sway, bend);
    // A slow, small rock on the leaf's stalk; gusts deepen it.
    float flutter = sin(t * (1.1 + 1.4 * fract(i_shape.w * 7.13)) + i_shape.w * 40.0) * i_sway.w * FLUTTER * (0.3 + abs(wind(c, t)));
    vec2 extent = vec2(i_shape.x, i_shape.x * i_shape.z) + 1.5 / u_scale;
    v_local = (corner * 2.0 - 1.0) * extent;
    px = c + rot(v_local, i_shape.y + flutter + a1 + a2);
  } else {
    float h = i_shape.y;
    vec2 at = i_ab.xy + vec2(sin(t * (0.3 + h) + h * 9.0), cos(t * (0.23 + h * 0.5) + h * 4.0)) * 28.0;
    v_local = (corner * 2.0 - 1.0) * i_shape.x * ${MOTE_REACH.toFixed(1)};
    px = at + v_local;
  }
  gl_Position = clipAt(px);
}
`,
  fragment: /* glsl */ `
flat in vec4 v_seg;
flat in vec4 v_shape;
flat in vec4 v_look;
flat in vec3 v_bark;
in vec2 v_local;

/*
 * A limb segment (or a plain stem): rounded bark across it, ridged along it, lit on the sun's side. Moss gathers on
 * the shaded side; ivy climbs the stem up to its ivy length.
 */
vec4 limb(vec2 px, float mist) {
  vec2 pa = px - v_seg.xy;
  vec2 ba = v_seg.zw - v_seg.xy;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
  float r = mix(v_shape.x, v_shape.y, h);
  float dist = length(pa - ba * h);
  float coverage = cover(dist - r);
  if (coverage <= 0.0) return vec4(0.0);
  float across = clamp(sign(ba.x * pa.y - ba.y * pa.x) * dist / max(r, 0.001), -1.0, 1.0);
  float haze = v_look.y;
  if (v_look.x > 2.5) return vec4(hazed(v_look.z + across * 0.04, haze, mist), coverage);

  float along = v_shape.z + h * length(ba);
  float seed = v_shape.w;
  float mossy = v_look.w;
  float side = v_bark.x;
  float ivy = v_bark.z;
  float roundness = sqrt(1.0 - across * across);
  float ridges = abs(gnoise(vec2(across * 2.2 + seed, along / max(r, 1.0) * 0.22)) - 0.5) * 2.0;
  float lit = clamp(0.5 + across * side * 0.5, 0.0, 1.0) * mix(0.55, 1.0, roundness);
  float tone = mix(0.04, 0.34, lit) + (ridges - 0.5) * 0.08;
  vec3 bark = hazed(tone + v_bark.y, haze, mist);
  // Moss and ivy in moss green at the light of the bark under them (pale bark aside).
  vec3 tint = min(MOSS * (luma(ramp(tone)) / max(luma(MOSS), 0.02)) * 1.1, vec3(1.0));
  vec3 green = mix(tint, ramp(mist), clamp(haze, 0.0, 1.0));
  float patches = gnoise(vec2(across * 1.3 + seed * 3.1, along / max(r, 1.0) * 0.1 + seed));
  float moss = smoothstep(0.6, 0.72, patches - across * side * 0.2 + mossy * 0.35 - 0.2) * mossy;
  bark = mix(bark, green, moss);

  if (along < ivy) {
    float stem = cover(abs(across - sin(along * 0.03 + seed * 5.0) * 0.55) * r - 0.6);
    float k = floor(along / 8.0);
    float leafSide = wrapCell(k, 2.0) < 0.5 ? 1.0 : -1.0;
    float at = (k + 0.5) * 8.0;
    vec2 q = vec2(along - at, (across - sin(at * 0.03 + seed * 5.0) * 0.55) * r - leafSide * 3.0);
    float grows = step(hash12(vec2(k, seed)), 0.9 - 0.5 * along / ivy);
    float ivyLeaf = cover(length(q * vec2(1.0, 1.35)) - 3.0) * grows * roundness;
    // Ivy leaves stand a little proud of the bark's light so they read against it.
    bark = mix(bark, green * 1.2, max(stem * 0.7, ivyLeaf));
  }
  return vec4(bark, coverage);
}

/* A pointed leaf with a midrib, tinted toward moss by v_look.w. */
vec4 leaf(float mist) {
  float halfLength = v_shape.x;
  float ratio = v_shape.z;
  float lx = v_local.x / halfLength;
  float ly = v_local.y / (halfLength * ratio);
  float e = lx * lx + ly * ly / max(0.08, 1.0 - lx * lx * 0.75);
  float coverage = cover((sqrt(e) - 1.0) * halfLength * ratio);
  if (coverage <= 0.0) return vec4(0.0);
  float rib = smoothstep(0.12, 0.0, abs(ly)) * smoothstep(1.0, 0.3, abs(lx));
  float haze = v_look.y;
  vec3 col = hazed(v_look.z - 0.04 * rib + lx * 0.03, haze, mist);
  col = mix(col, MOSS * mix(0.8, 1.1, v_look.z), v_look.w * (1.0 - clamp(haze, 0.0, 1.0)));
  return vec4(col, coverage);
}

/* A mote catching the light by day, a pulsing firefly by night. */
vec4 mote(vec2 px, vec2 view, float t) {
  float h = v_shape.y;
  float d = length(v_local);
  // The halo eases to nothing before the quad's inscribed circle, so no square edge ever shows.
  float glow = (exp(-d / v_shape.x) + exp(-d / (v_shape.x * 4.7)) * 0.3)
    * (1.0 - smoothstep(0.55, 1.0, d / (v_shape.x * ${MOTE_REACH.toFixed(1)})));
  float pulse = pow(0.5 + 0.5 * sin(t * (0.8 + h) + h * 30.0), 3.0);
  float dark = night();
  float strength = mix(0.5 * (0.2 + glowAt(px, view)), 1.0, dark);
  return vec4(mix(GLOW, FIREFLY, dark), clamp(glow * pulse, 0.0, 1.0) * strength);
}

vec4 sprite(vec2 px, vec2 view, float t) {
  float kind = v_look.x;
  float mist = mistAt(px, view);
  vec4 color = kind < 0.5 || kind > 2.5 ? limb(px, mist) : kind < 1.5 ? leaf(mist) : mote(px, view, t);
  return vec4(frame(color.rgb, px, view), color.a);
}
`,
};

export default FOREST_SPRITES;
