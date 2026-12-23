/*
 * Exports:
 * - SamplingHeapProfileNode/SamplingHeapProfile: the V8 sampling heap profile tree a summary reads.
 * - SamplingHeapProfileSchema: validate one sampling heap profile from the Browse driver.
 * - HeapSamplingSummary: sampled bytes plus the top allocating functions and call stacks.
 * - summarizeSamplingHeapProfile: attribute a sampling heap profile's bytes to functions and stacks.
 */
import { z } from "workbench-shared/schema";
import { formatProfileFrame } from "workbench-shared/process/cpu-profile";
import { ProfileCallFrameSchema, type CpuProfile } from "workbench-shared/process/cpu-profile-exchange";

const TOP_FUNCTIONS = 15;
const TOP_STACKS = 8;
const STACK_DEPTH = 10;
const ROOT_FRAME = "(root)";

export interface SamplingHeapProfileNode {
  callFrame: CpuProfile["nodes"][number]["callFrame"];
  children: SamplingHeapProfileNode[];
  selfSize: number;
}

export interface SamplingHeapProfile {
  head: SamplingHeapProfileNode;
}

const SamplingHeapProfileNodeSchema: z.ZodType<SamplingHeapProfileNode> = z.lazy(() => z.object({
  callFrame: ProfileCallFrameSchema,
  children: z.array(SamplingHeapProfileNodeSchema),
  selfSize: z.number(),
}));

export const SamplingHeapProfileSchema: z.ZodType<SamplingHeapProfile> = z.object({ head: SamplingHeapProfileNodeSchema });

/** Bytes per label, largest first. */
export interface HeapSamplingSummary {
  functions: Array<[label: string, bytes: number]>;
  stacks: Array<[label: string, bytes: number]>;
  totalBytes: number;
}

function ranked(bytes: Map<string, number>, limit: number) {
  return [...bytes].sort((left, right) => right[1] - left[1]).slice(0, limit);
}

/** A stack reads leaf first, `<` pointing at each caller, cut to the frames nearest the allocation. */
export function summarizeSamplingHeapProfile(profile: SamplingHeapProfile): HeapSamplingSummary {
  const functions = new Map<string, number>();
  const stacks = new Map<string, number>();
  let totalBytes = 0;
  const pending: Array<{ node: SamplingHeapProfileNode; stack: readonly string[] }> = [{ node: profile.head, stack: [] }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const label = formatProfileFrame(next.node.callFrame);
    const stack = label === ROOT_FRAME ? next.stack : [...next.stack, label];
    if (next.node.selfSize > 0) {
      totalBytes += next.node.selfSize;
      functions.set(label, (functions.get(label) ?? 0) + next.node.selfSize);
      const key = stack.slice(-STACK_DEPTH).reverse().join(" < ") || label;
      stacks.set(key, (stacks.get(key) ?? 0) + next.node.selfSize);
    }
    for (const child of next.node.children) pending.push({ node: child, stack });
  }
  return { functions: ranked(functions, TOP_FUNCTIONS), stacks: ranked(stacks, TOP_STACKS), totalBytes };
}
