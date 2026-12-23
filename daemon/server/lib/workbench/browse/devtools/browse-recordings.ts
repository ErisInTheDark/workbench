/*
 * Exports:
 * - HeapSnapshotWorkerMessage: what the heap snapshot worker posts back.
 * - BrowseRecordingContext: workspace bounds and cancellation for one recording command.
 * - runBrowseRecording: run one Browse command; DevTools recording results get their raw artifact written to `--out`
 *   and their output replaced by a readable summary, everything else passes through.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { logProcess } from "workbench-shared/process/process-log";
import { formatCpuProfileSummary, summarizeCpuProfile } from "workbench-shared/process/cpu-profile";
import { CpuProfileSchema } from "workbench-shared/process/cpu-profile-exchange";
import { z } from "workbench-shared/schema";
import type { WorkbenchBrowseCommandResponse } from "workbench-shared/types";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";

import startBundledWorker from "../../../bundled-worker";
import type { WorkbenchBrowseAgentCommand } from "../actions/browse-action-registry";
import { resolveBrowseMarkdownWorkspacePath } from "../browse-markdown-runtime";
import { SamplingHeapProfileSchema, summarizeSamplingHeapProfile } from "./heap-sampling-summary";
import type { HeapSnapshotSummary } from "./heap-snapshot-summary";

export type HeapSnapshotWorkerMessage =
  | { kind: "completed"; summary: HeapSnapshotSummary }
  | { kind: "failed"; message: string };

export interface BrowseRecordingContext {
  cwd: string;
  signal: AbortSignal;
  workspaceRootPaths: readonly string[];
}

type RunCommand = (command: WorkbenchBrowseAgentCommand) => Promise<WorkbenchBrowseCommandResponse>;

const SNAPSHOT_WORKER_URL = new URL("./heap-snapshot-worker.ts", import.meta.url);
const SNAPSHOT_SUMMARY_DEADLINE_MS = 5 * 60_000;
const MAX_NAME_LENGTH = 100;

const HeapUsageResultSchema = z.object({ totalBytes: z.number(), usedBytes: z.number() });
const HeapGcResultSchema = z.object({ afterBytes: z.number(), beforeBytes: z.number(), totalBytes: z.number() });
const HeapReadingsSchema = z.object({
  endBytes: z.number().nullable(),
  failure: z.string().nullable(),
  peakBytes: z.number().nullable(),
  startBytes: z.number().nullable(),
});
const HeapSampleResultSchema = z.object({ garbage: z.boolean(), heap: HeapReadingsSchema, profile: SamplingHeapProfileSchema });
const ProfileResultSchema = z.object({ durationMs: z.number(), profile: CpuProfileSchema });
const RawProfileSchema = z.object({ profile: z.record(z.string(), z.unknown()) });

function megabytes(bytes: number) {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function count(value: number) {
  return value.toLocaleString("en-NZ");
}

function rows(entries: ReadonlyArray<readonly [label: string, bytes: number]>) {
  return entries.map(([label, bytes]) => `  ${megabytes(bytes).padStart(10)}  ${label}`);
}

function heapLine(heap: z.infer<typeof HeapReadingsSchema>) {
  if (heap.startBytes === null || heap.peakBytes === null || heap.endBytes === null) return [];
  return [
    `heap ${megabytes(heap.startBytes)} → peak ${megabytes(heap.peakBytes)} → ${megabytes(heap.endBytes)}`,
    ...heap.failure ? [`heap readings stopped early: ${heap.failure}`] : [],
  ];
}

/** Constructor names include whole DOM tags; the summary needs enough to recognise one, not its full class list. */
function shortName(name: string) {
  return name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH - 3)}...` : name;
}

function rawFileLine(label: string, outputPath: string | undefined) {
  return outputPath ? [`raw ${label}: ${outputPath}`] : [];
}

function failed(response: WorkbenchBrowseCommandResponse, error: string): WorkbenchBrowseCommandResponse {
  return { ...response, error, exitCode: response.exitCode ?? 1, ok: false, stdout: "" };
}

function summarized(response: WorkbenchBrowseCommandResponse, lines: readonly string[]): WorkbenchBrowseCommandResponse {
  return { ...response, stdout: `${lines.join("\n")}\n` };
}

function parseResult(response: WorkbenchBrowseCommandResponse): unknown {
  return JSON.parse(response.stdout) as unknown;
}

async function writeRawProfile(target: string, response: WorkbenchBrowseCommandResponse) {
  const raw = conformToZodSchema(RawProfileSchema, parseResult(response));
  if (!raw.success) throw new Error("Browse recording returned no raw profile to write.");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(raw.data.profile));
}

function summarizeSnapshotOnWorker(snapshotPath: string, signal: AbortSignal) {
  return new Promise<HeapSnapshotSummary>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = startBundledWorker(SNAPSHOT_WORKER_URL, { workerData: { path: snapshotPath } });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener("abort", onAbort);
      worker.terminate().catch((error: unknown) => logProcess({ source: "BROWSE", subject: "heap snapshot worker termination", status: "failed", error }));
      finish();
    };
    const deadline = setTimeout(() => settle(() => reject(new Error("Heap snapshot summary ran past its deadline."))), SNAPSHOT_SUMMARY_DEADLINE_MS);
    const onAbort = () => settle(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: HeapSnapshotWorkerMessage) => settle(() => (
      message.kind === "completed" ? resolve(message.summary) : reject(new Error(message.message))
    )));
    worker.once("error", error => settle(() => reject(error)));
    worker.once("exit", code => settle(() => reject(new Error(`Heap snapshot worker exited early with code ${code}.`))));
  });
}

function formatSnapshotSummary(summary: HeapSnapshotSummary, outputPath: string | undefined) {
  return [
    `heap snapshot: ${count(summary.nodeCount)} nodes · ${megabytes(summary.totalBytes)} · ${count(summary.unreachableCount)} unreachable`,
    "by type (shallow · count):",
    ...summary.types.map(({ bytes, count: total, type }) => `  ${megabytes(bytes).padStart(10)}  ${count(total).padStart(10)}×  ${type}`),
    "top constructors (retained · shallow · count):",
    ...summary.constructors.map(({ count: total, name, retainedBytes, shallowBytes }) =>
      `  ${megabytes(retainedBytes).padStart(10)}  ${megabytes(shallowBytes).padStart(10)}  ${count(total).padStart(10)}×  ${shortName(name)}`),
    "shortest retainer paths (largest instance):",
    ...summary.retainers.map(({ name, path: retainer }) => `  ${shortName(name)}: ${retainer}`),
    ...rawFileLine("snapshot", outputPath),
  ];
}

async function finishHeapSnapshot(command: WorkbenchBrowseAgentCommand, target: string | null, context: BrowseRecordingContext, run: RunCommand) {
  const snapshotPath = target ?? path.join(os.tmpdir(), `workbench-browse-${randomUUID()}.heapsnapshot`);
  try {
    const response = await run(withParams(command, { path: snapshotPath }));
    if (!response.ok) return response;
    try {
      return summarized(response, formatSnapshotSummary(await summarizeSnapshotOnWorker(snapshotPath, context.signal), command.outputPath));
    } catch (error) {
      if (error === context.signal.reason) throw error;
      return failed(response, `Heap snapshot summary failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    if (!target) await fs.rm(snapshotPath, { force: true });
  }
}

function withParams(command: WorkbenchBrowseAgentCommand, params: Record<string, string>): WorkbenchBrowseAgentCommand {
  const { runtimeRequest } = command;
  if (runtimeRequest.kind !== "command") return command;
  return { ...command, runtimeRequest: { ...runtimeRequest, params: { ...runtimeRequest.params, ...params } } };
}

/** Summaries for recording results whose driver output is a finished measurement. */
const SUMMARIES: Readonly<Record<string, (response: WorkbenchBrowseCommandResponse, command: WorkbenchBrowseAgentCommand) => readonly string[] | string>> = {
  "workbench.heapGc": (response) => {
    const result = conformToZodSchema(HeapGcResultSchema, parseResult(response));
    if (!result.success) return "Browse heap gc returned no usable heap reading.";
    return [`heap ${megabytes(result.data.beforeBytes)} → ${megabytes(result.data.afterBytes)} after garbage collection (${megabytes(result.data.totalBytes)} heap)`];
  },
  "workbench.heapSample": (response, command) => {
    const result = conformToZodSchema(HeapSampleResultSchema, parseResult(response));
    if (!result.success) return "Browse heap sampling returned no usable profile.";
    const summary = summarizeSamplingHeapProfile(result.data.profile);
    return [
      `sampled ${megabytes(summary.totalBytes)} (${result.data.garbage ? "collected garbage included" : "survivors only"})`,
      ...heapLine(result.data.heap),
      "top allocating functions:",
      ...rows(summary.functions),
      "top stacks (allocation < caller):",
      ...rows(summary.stacks),
      ...rawFileLine("profile", command.outputPath),
    ];
  },
  "workbench.heapUsage": (response) => {
    const result = conformToZodSchema(HeapUsageResultSchema, parseResult(response));
    if (!result.success) return "Browse heap usage returned no usable heap reading.";
    return [`heap ${megabytes(result.data.usedBytes)} used of ${megabytes(result.data.totalBytes)}`];
  },
  "workbench.profile": (response, command) => {
    const result = conformToZodSchema(ProfileResultSchema, parseResult(response));
    if (!result.success) return "Browse CPU profile returned no usable profile.";
    return [
      `profiled ${(result.data.durationMs / 1_000).toFixed(1)}s`,
      formatCpuProfileSummary(summarizeCpuProfile(result.data.profile)),
      ...rawFileLine("profile", command.outputPath),
    ];
  },
};

function isStart(command: WorkbenchBrowseAgentCommand) {
  return command.runtimeRequest.kind === "command" && command.runtimeRequest.params.operation === "start";
}

export async function runBrowseRecording(command: WorkbenchBrowseAgentCommand, context: BrowseRecordingContext, run: RunCommand): Promise<WorkbenchBrowseCommandResponse> {
  const driverCommand = command.runtimeRequest.kind === "command" ? command.runtimeRequest.command : null;
  const isSnapshot = driverCommand === "workbench.heapSnapshot";
  const summarize = driverCommand ? SUMMARIES[driverCommand] : undefined;
  if ((!isSnapshot && !summarize) || isStart(command)) return await run(command);
  const startedAt = Date.now();
  let target: string | null = null;
  try {
    target = command.outputPath ? resolveBrowseMarkdownWorkspacePath(context, command.outputPath) : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { durationMs: Date.now() - startedAt, error: message, exitCode: null, ok: false, stderr: "", stdout: "" };
  }
  if (isSnapshot) return await finishHeapSnapshot(command, target, context, run);
  const response = await run(command);
  if (!response.ok || !summarize) return response;
  try {
    if (target) await writeRawProfile(target, response);
    const lines = summarize(response, command);
    return typeof lines === "string" ? failed(response, lines) : summarized(response, lines);
  } catch (error) {
    return failed(response, error instanceof Error ? error.message : String(error));
  }
}
