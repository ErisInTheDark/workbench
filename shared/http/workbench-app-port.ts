/*
 * Exports:
 * - WORKBENCH_APP_PORT_PATH: same-origin HTTP route for reading and changing the foreground app listener port.
 * - WorkbenchAppPortSource/WorkbenchAppPortSnapshot: active listener state, and whether the browser can reach its loopback origin, shared by the app server and browser settings UI.
 * - WorkbenchAppPortUpdateRequest: bounded port-change request contract.
 * - WorkbenchAppPortSnapshotSchema/WorkbenchAppPortUpdateRequestSchema: validated JSON boundary.
 */
import { z } from "workbench-shared/schema";

export const WORKBENCH_APP_PORT_PATH = "/api/workbench-app-port";

export type WorkbenchAppPortSource = "environment" | "random" | "setting";

export interface WorkbenchAppPortSnapshot {
  appOrigin: string;
  currentPort: number;
  editable: boolean;
  source: WorkbenchAppPortSource;
  stableOrigin?: string | null;
  /** Whether this browser runs on the app's machine, so `appOrigin` reaches the app. */
  loopbackReachable?: boolean;
  /** Where this browser loads vis pages: the vis listener's own origin, never the app's. */
  visOrigin?: string | null;
}

export interface WorkbenchAppPortUpdateRequest {
  port: number;
}

export const WorkbenchAppPortSnapshotSchema = z.object({
  appOrigin: z.string().url().refine((value) => {
    const origin = new URL(value);
    return origin.protocol === "http:" && origin.hostname === "127.0.0.1"
      && Boolean(origin.port) && origin.origin === value;
  }, "Expected a bound loopback HTTP origin."),
  currentPort: z.number().int().min(1).max(65_535),
  editable: z.boolean(),
  source: z.enum(["environment", "random", "setting"]),
  stableOrigin: z.url().refine(value => new URL(value).origin === value
    && ["http:", "https:"].includes(new URL(value).protocol)).nullable().default(null),
  loopbackReachable: z.boolean().default(false),
  visOrigin: z.url().refine(value => new URL(value).origin === value
    && ["http:", "https:"].includes(new URL(value).protocol)).nullable().default(null),
}).strict().superRefine((value, context) => {
  if (Number(new URL(value.appOrigin).port) !== value.currentPort) {
    context.addIssue({
      code: "custom",
      message: "Origin port must match currentPort.",
      path: ["appOrigin"],
    });
  }
});
export const WorkbenchAppPortUpdateRequestSchema = z.object({
  port: z.number().int().min(1).max(65_535),
}).strict();
