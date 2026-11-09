/*
 * Exports:
 * - DaemonCpuProfile: the inspector CPU profile shape the summary reads.
 * - CpuProfileSummary: idle/GC/V8-internal totals plus the top self and inclusive frames, in microseconds.
 * - summarizeCpuProfile: attribute a profile's sample time to frames.
 * - formatCpuProfileSummary: render a summary as shares and ranked frames.
 * - captureDaemonCpuProfile: sample the daemon main thread in-process for a while, write the `.cpuprofile` under the data
 *   root's diagnostics folder, and return its path with a summary at source lines that also reports whole-process CPU.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { findSourceMap, type SourceMapping } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface DaemonCpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number; columnNumber?: number };
    children?: number[];
  }>;
  samples?: number[];
  timeDeltas?: number[];
}

const SAMPLING_INTERVAL_US = 1_000;
const TOP_FRAMES = 15;
/** V8's pseudo-frames: time the thread spent outside JS. */
const IDLE = "(idle)";
const GC = "(garbage collector)";
const PROGRAM = "(program)";
const PSEUDO_FRAMES = new Set([IDLE, GC, PROGRAM, "(root)"]);

function frameLabel(frame: DaemonCpuProfile["nodes"][number]["callFrame"]) {
  const name = frame.functionName || "(anonymous)";
  if (!frame.url) return name;
  const file = frame.url.replace(/^file:\/\/\/?/u, "").replace(/\\/gu, "/").replace(/^.*?\/(daemon|shared|instructions|node_modules)\//u, "$1/");
  return `${name} ${file}:${frame.lineNumber + 1}`;
}

function percent(part: number, whole: number) {
  return `${whole ? ((part / whole) * 100).toFixed(1) : "0.0"}%`;
}

function ranked(times: Map<string, number>) {
  return [...times].sort((left, right) => right[1] - left[1]).slice(0, TOP_FRAMES);
}

/** Microseconds per frame label, largest first. */
export interface CpuProfileSummary {
  totalUs: number;
  idleUs: number;
  gcUs: number;
  programUs: number;
  self: Array<[label: string, us: number]>;
  inclusive: Array<[label: string, us: number]>;
}

/**
 * Each sample's delta is charged to its leaf frame (self) and once to every distinct frame on its stack (inclusive), so
 * recursion never counts a frame twice.
 */
export function summarizeCpuProfile(profile: DaemonCpuProfile): CpuProfileSummary {
  const nodes = new Map(profile.nodes.map(node => [node.id, node]));
  const parents = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
  const self = new Map<string, number>();
  const inclusive = new Map<string, number>();
  let total = 0;
  const deltas = profile.timeDeltas ?? [];
  (profile.samples ?? []).forEach((id, index) => {
    // A sample's delta measures the time until the next one; the last sample has none.
    const time = deltas[index + 1] ?? 0;
    const leaf = nodes.get(id);
    if (!leaf || !time) return;
    total += time;
    const leafLabel = frameLabel(leaf.callFrame);
    self.set(leafLabel, (self.get(leafLabel) ?? 0) + time);
    const seen = new Set<string>();
    for (let cursor: number | undefined = id; cursor !== undefined; cursor = parents.get(cursor)) {
      const label = frameLabel(nodes.get(cursor)!.callFrame);
      if (PSEUDO_FRAMES.has(label) || seen.has(label)) continue;
      seen.add(label);
      inclusive.set(label, (inclusive.get(label) ?? 0) + time);
    }
  });
  return {
    totalUs: total,
    idleUs: self.get(IDLE) ?? 0,
    gcUs: self.get(GC) ?? 0,
    programUs: self.get(PROGRAM) ?? 0,
    self: ranked(new Map([...self].filter(([label]) => !PSEUDO_FRAMES.has(label)))),
    inclusive: ranked(inclusive),
  };
}

/** `idle` means outside JS between loop phases, not an idle thread: native work there only shows in process CPU. */
export function formatCpuProfileSummary(summary: CpuProfileSummary) {
  const { totalUs, idleUs, gcUs, programUs } = summary;
  const rows = (frames: CpuProfileSummary["self"]) => frames
    .map(([label, us]) => `  ${percent(us, totalUs).padStart(6)} ${(us / 1_000).toFixed(0).padStart(7)}ms ${label}`);
  return [
    `main thread: ${percent(totalUs - idleUs - gcUs - programUs, totalUs)} JS, ${percent(gcUs, totalUs)} GC, `
      + `${percent(programUs, totalUs)} V8 internal, ${percent(idleUs, totalUs)} idle`,
    "top self:",
    ...rows(summary.self),
    "top inclusive:",
    ...rows(summary.inclusive),
  ].join("\n");
}

/** The profile with each frame at its source line: V8 reports positions in tsx's transpiled output, which packs many source lines into few. */
function atSourceLines(profile: DaemonCpuProfile): DaemonCpuProfile {
  return {
    ...profile,
    nodes: profile.nodes.map(node => {
      const { url, lineNumber, columnNumber } = node.callFrame;
      const entry = url.startsWith("file:") && columnNumber !== undefined
        ? findSourceMap(url)?.findEntry(lineNumber, columnNumber)
        : undefined;
      // An unmapped position yields an empty entry.
      const original = entry && "originalLine" in entry ? (entry as SourceMapping).originalLine : undefined;
      return original === undefined ? node : { ...node, callFrame: { ...node.callFrame, lineNumber: original } };
    }),
  };
}

/** Profiles only the main thread; worker threads, the libuv pool and native work show up in the process CPU line. */
export async function captureDaemonCpuProfile(dataRootPath: string, seconds: number, signal: AbortSignal) {
  const directory = path.join(dataRootPath, "daemon", "diagnostics");
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `cpu-${new Date().toISOString().replace(/[:.]/gu, "-")}.cpuprofile`);
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    await session.post("Profiler.start");
    await sleep(seconds * 1_000, undefined, { signal });
    const { profile } = await session.post("Profiler.stop");
    const cpu = process.cpuUsage(cpuBefore);
    const elapsedMs = performance.now() - startedAt;
    await writeFile(target, JSON.stringify(profile));
    const processCpu = `process CPU (all threads): ${(((cpu.user + cpu.system) / 1_000 / elapsedMs) * 100).toFixed(0)}% of one core`
      + ` (user ${(cpu.user / 1e6).toFixed(1)}s, system ${(cpu.system / 1e6).toFixed(1)}s over ${(elapsedMs / 1_000).toFixed(1)}s)`;
    return { path: target, summary: `${processCpu}\n${formatCpuProfileSummary(summarizeCpuProfile(atSourceLines(profile)))}` };
  } finally {
    // Disconnecting stops a running profiler, so an aborted capture leaves none behind in the daemon.
    session.disconnect();
  }
}
