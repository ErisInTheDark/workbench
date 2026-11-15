/*
 * Exports:
 * - conformWorkspaceObservation: repair app observations, returning conformed app-state payloads.
 * - conformDaemonWorkspaceObservation: repair daemon observations without inventing envelope identity.
 * - conformWorkspaceObservationDelta: reject patches whose conformance discarded operations.
 * - applyWorkspaceObservationDelta: apply a conformed-per-node delta onto a held app observation, keeping untouched subtrees.
 * - applyDaemonWorkspaceObservationDelta: the same onto a held daemon observation.
 * - describeObservationRepairs: bounded repair paths without payload values.
 */
import { z } from "zod";
import { conformWorkbenchClientStateResponse } from "../../state/workbench-client-state-conformance";
import { conformToZodSchema, type ZodSchemaRepair } from "../zod-schema-conformer";
import { applyObservationDelta, type ObservationDelta } from "./observation-patch";
import {
  DaemonWorkspaceObservationSchema, WorkspaceObservationSchema, WorkspaceObservationDeltaSchema,
  daemonObservationShape, workspaceObservationShape,
  type DaemonWorkspaceObservation, type WorkspaceObservation, type WorkspaceObservationDelta,
} from "./workspace-observation";

const payload = z.looseObject({ kind: z.string(), data: z.unknown().optional() });

export function conformWorkspaceObservation(value: unknown): ZodSchemaRepair<WorkspaceObservation> {
  const addressed = conformToZodSchema(payload, value);
  if (!addressed.success || addressed.data.kind !== "appState" || addressed.data.data == null) {
    return conformToZodSchema(WorkspaceObservationSchema, value);
  }
  const state = conformWorkbenchClientStateResponse(addressed.data.data);
  const repairedPaths = state.repairedPaths.map(path => ["data", ...path]);
  if (!("data" in state)) return { success: false, repairedPaths, discardedPaths: state.issues.map(issue => ["data", ...issue.path]) };
  const result = conformToZodSchema(WorkspaceObservationSchema, { ...addressed.data, data: state.data });
  return {
    ...result, repairedPaths: [...repairedPaths, ...result.repairedPaths],
    // Relational repairs ending at a row index drop that row; field repairs strip extras or fill declared defaults.
    discardedPaths: [...repairedPaths.filter(path => typeof path.at(-1) === "number"), ...result.discardedPaths],
  };
}

export function conformDaemonWorkspaceObservation(value: unknown) {
  return conformToZodSchema(DaemonWorkspaceObservationSchema, value);
}

export function conformWorkspaceObservationDelta(value: unknown): ZodSchemaRepair<WorkspaceObservationDelta> {
  const result = conformToZodSchema(WorkspaceObservationDeltaSchema, value);
  if (result.discardedPaths.length) return {
    success: false, repairedPaths: result.repairedPaths, discardedPaths: result.discardedPaths,
  };
  return result;
}

type RepairReport = (paths: PropertyKey[][]) => void;

/**
 * The kind's shape conforms every field, item and record value a delta changes, so the held value is never reparsed
 * whole: a tick on a large observation costs its changed node, and untouched subtrees keep their identity for
 * downstream equality checks. Throws when the delta cannot apply; the holder resyncs.
 */
export function applyWorkspaceObservationDelta(value: WorkspaceObservation, delta: ObservationDelta, onRepair?: RepairReport): WorkspaceObservation {
  const applied = applyObservationDelta(value, delta, workspaceObservationShape(value.kind), onRepair);
  if (applied.kind !== "appState") return applied;
  // App state rows reference each other; only a whole pass finds rows a change orphaned.
  const conformed = conformWorkspaceObservation(applied);
  if (!conformed.success || conformed.discardedPaths.length) throw new Error("The workspace delta discarded invalid data.");
  return conformed.data;
}

export function applyDaemonWorkspaceObservationDelta(value: DaemonWorkspaceObservation, delta: ObservationDelta,
  onRepair?: RepairReport): DaemonWorkspaceObservation {
  return applyObservationDelta(value, delta, daemonObservationShape(value.kind), onRepair);
}

export function describeObservationRepairs(paths: readonly PropertyKey[][]) {
  return paths.slice(0, 5).map(path => path.map(String).join(".") || "<root>").join(", ")
    .concat(paths.length > 5 ? ` (+${paths.length - 5} more)` : "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, 1_000);
}
