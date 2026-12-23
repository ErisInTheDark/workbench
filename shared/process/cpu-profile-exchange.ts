/*
 * Exports:
 * - CpuProfile: the inspector CPU profile shape a summary reads.
 * - ProfileCallFrameSchema/CpuProfileSchema: validate one V8 profile call frame and one inspector CPU profile.
 * - CapturedCpuProfile: one capture's profile and its readable summary.
 * - CPU_PROFILE_QUERY_METHOD/CPU_PROFILE_RESULT_METHOD: daemon-to-app profile exchange over the shared socket.
 * - CpuProfileQueryNotificationSchema/CpuProfileResultNotificationSchema: validate that exchange.
 */
import { z } from "workbench-shared/schema";

export interface CpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number; columnNumber?: number };
    children?: number[];
  }>;
  samples?: number[];
  timeDeltas?: number[];
}

export interface CapturedCpuProfile {
  profile: CpuProfile;
  summary: string;
}

export const CPU_PROFILE_QUERY_METHOD = "workbench/cpu-profile/query";
export const CPU_PROFILE_RESULT_METHOD = "workbench/cpu-profile/result";

export const ProfileCallFrameSchema: z.ZodType<CpuProfile["nodes"][number]["callFrame"]> = z.object({
  functionName: z.string(), url: z.string(), lineNumber: z.number(), columnNumber: z.number().optional(),
});

export const CpuProfileSchema: z.ZodType<CpuProfile> = z.object({
  nodes: z.array(z.object({
    id: z.number(),
    callFrame: ProfileCallFrameSchema,
    children: z.array(z.number()).optional(),
  })),
  samples: z.array(z.number()).optional(),
  timeDeltas: z.array(z.number()).optional(),
});

export const CpuProfileQueryNotificationSchema = z.object({
  method: z.literal(CPU_PROFILE_QUERY_METHOD),
  params: z.object({ requestId: z.string().min(1), seconds: z.number().int().positive() }),
});

export const CpuProfileResultNotificationSchema = z.object({
  method: z.literal(CPU_PROFILE_RESULT_METHOD),
  params: z.object({
    requestId: z.string().min(1),
    result: z.union([
      z.object({ profile: CpuProfileSchema, summary: z.string() }),
      z.object({ failure: z.string() }),
    ]),
  }),
});
