/*
 * Exports:
 * - formatProfileFrame: label one V8 profile call frame by function and source line.
 * - CpuProfileSummary: idle/GC/V8-internal totals plus the top self and inclusive frames, in microseconds.
 * - summarizeCpuProfile: attribute a profile's sample time to frames.
 * - formatCpuProfileSummary: render a summary as shares and ranked frames.
 * - CpuSampleProbe: one extra measurement over a capture's window, reported beside its summary.
 * - LoopWorker: a named worker thread whose event-loop busy share a probe can read.
 * - workerLoopProbe: probe each listed worker's event-loop busy share over the window; the main-thread profile cannot see them.
 * - captureCpuProfile: sample this process's main thread for a while and summarize it at source lines beside whole-process
 *   CPU and each probe's report.
 * - writeCpuProfile: write a capture's `.cpuprofile` under a diagnostics folder and return its path.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { findSourceMap, type SourceMapping } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Worker } from "node:worker_threads";

import type { CapturedCpuProfile, CpuProfile } from "./cpu-profile-exchange.ts";

const SAMPLING_INTERVAL_US = 1_000;
const TOP_FRAMES = 15;
/** V8's pseudo-frames: time the thread spent outside JS. */
const IDLE = "(idle)";
const GC = "(garbage collector)";
const PROGRAM = "(program)";
const PSEUDO_FRAMES = new Set([IDLE, GC, PROGRAM, "(root)"]);

/** `name file:line` with repository-relative files and origin-relative page URLs. */
export function formatProfileFrame(frame: CpuProfile["nodes"][number]["callFrame"]) {
  const name = frame.functionName || "(anonymous)";
  if (!frame.url) return name;
  const file = /^https?:\/\//u.test(frame.url)
    ? frame.url.replace(/^https?:\/\/[^/]+\//u, "")
    : frame.url.replace(/^file:\/\/\/?/u, "").replace(/\\/gu, "/").replace(/^.*?\/(daemon|app|shared|instructions|node_modules)\//u, "$1/");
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
export function summarizeCpuProfile(profile: CpuProfile): CpuProfileSummary {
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
    const leafLabel = formatProfileFrame(leaf.callFrame);
    self.set(leafLabel, (self.get(leafLabel) ?? 0) + time);
    const seen = new Set<string>();
    for (let cursor: number | undefined = id; cursor !== undefined; cursor = parents.get(cursor)) {
      const label = formatProfileFrame(nodes.get(cursor)!.callFrame);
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

/**
 * The profile with each frame at its source line: V8 reports positions in tsx's transpiled output, which packs many
 * source lines into few. Source maps only resolve in the process that loaded the code, so the profiled process maps them.
 */
function atSourceLines(profile: CpuProfile): CpuProfile {
  return {
    ...profile,
    nodes: profile.nodes.map(node => {
      const { url, lineNumber, columnNumber } = node.callFrame;
      const entry = url.startsWith("file:") && columnNumber !== undefined
        ? findSourceMap(url)?.findEntry(lineNumber, columnNumber)
        : undefined;
      // An unmapped position yields an empty entry.
      // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
      const original = entry && "originalLine" in entry ? (entry as SourceMapping).originalLine : undefined;
      return original === undefined ? node : { ...node, callFrame: { ...node.callFrame, lineNumber: original } };
    }),
  };
}

/** Starts as sampling begins; the returned function ends the window and returns its report lines. */
export type CpuSampleProbe = () => () => string[];

export interface LoopWorker {
  name: string;
  worker: Pick<Worker, "performance">;
}

/**
 * A worker's loop counts as busy while it runs anything, synchronous native work such as SQLite included. Workers listed at
 * the end but not the start count from their own start; workers gone by the end are only counted, since an exited worker
 * has no loop left to read.
 */
export function workerLoopProbe(list: () => readonly LoopWorker[]): CpuSampleProbe {
  return () => {
    const before = new Map(list().map(({ worker }) => [worker, worker.performance.eventLoopUtilization()]));
    return () => {
      const after = list();
      const rows = after.map(({ name, worker }) => {
        const since = before.get(worker);
        const { active, utilization } = since
          ? worker.performance.eventLoopUtilization(since)
          : worker.performance.eventLoopUtilization();
        return { label: since ? name : `${name} (started during sample)`, active, utilization };
      }).sort((left, right) => right.active - left.active);
      const gone = [...before.keys()].filter(worker => !after.some(entry => entry.worker === worker)).length;
      if (!rows.length && !gone) return [];
      return [
        "worker loops (busy share of their window):",
        ...rows.map(({ label, active, utilization }) => `  ${percent(utilization, 1).padStart(6)} ${active.toFixed(0).padStart(7)}ms ${label}`),
        ...gone ? [`  ${gone} worker${gone === 1 ? "" : "s"} exited during the sample`] : [],
      ];
    };
  };
}

/** Profiles only the main thread; worker threads, the libuv pool and native work show up in the process CPU line and probes. */
export async function captureCpuProfile(seconds: number, signal: AbortSignal, probes: readonly CpuSampleProbe[] = []): Promise<CapturedCpuProfile> {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    const finishProbes = probes.map(probe => probe());
    await session.post("Profiler.start");
    await sleep(seconds * 1_000, undefined, { signal });
    const { profile } = await session.post("Profiler.stop");
    const cpu = process.cpuUsage(cpuBefore);
    const elapsedMs = performance.now() - startedAt;
    const probed = finishProbes.flatMap(finish => finish());
    const processCpu = `process CPU (all threads): ${(((cpu.user + cpu.system) / 1_000 / elapsedMs) * 100).toFixed(0)}% of one core`
      + ` (user ${(cpu.user / 1e6).toFixed(1)}s, system ${(cpu.system / 1e6).toFixed(1)}s over ${(elapsedMs / 1_000).toFixed(1)}s)`;
    return {
      profile,
      summary: [processCpu, ...probed, formatCpuProfileSummary(summarizeCpuProfile(atSourceLines(profile)))].join("\n"),
    };
  } finally {
    // Disconnecting stops a running profiler, so an aborted capture leaves none behind in the process.
    session.disconnect();
  }
}

/** `label` names the profiled process in the file name, so daemon and app profiles sit side by side. */
export async function writeCpuProfile(directory: string, label: string, profile: CpuProfile) {
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `cpu-${label}-${new Date().toISOString().replace(/[:.]/gu, "-")}.cpuprofile`);
  await writeFile(target, JSON.stringify(profile));
  return target;
}
