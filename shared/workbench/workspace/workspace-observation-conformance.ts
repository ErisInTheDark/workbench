/*
 * Exports:
 * - conformWorkspaceObservation: repair app observations, returning conformed app-state payloads.
 * - conformDaemonWorkspaceObservation: repair daemon observations without inventing envelope identity.
 * - conformWorkspaceObservationDelta: reject patches whose conformance discarded operations.
 * - HeldWorkspaceObservation/HeldDaemonWorkspaceObservation: a held app or daemon observation's wire value and conformed view.
 * - applyWorkspaceObservationDelta: apply a delta onto a held app observation, re-reading only touched view nodes.
 * - applyDaemonWorkspaceObservationDelta: the same onto a held daemon observation.
 * - describeObservationRepairs: bounded repair paths without payload values.
 */
import { z } from "workbench-shared/schema";
import { conformWorkbenchClientStateResponse } from "../../state/workbench-client-state-conformance";
import { conformToZodSchema, type ZodSchemaRepair } from "../zod-schema-conformer";
import {
  applyObservationDelta, applyObservationWire, type HeldObservation, type ObservationConformance, type ObservationDelta,
} from "./observation-patch";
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

export type HeldWorkspaceObservation = HeldObservation<WorkspaceObservation>;
export type HeldDaemonWorkspaceObservation = HeldObservation<DaemonWorkspaceObservation>;
type ConformanceReport = (report: ObservationConformance) => void;

/**
 * The kind's shape re-reads only what a delta changed, so the held view is never reparsed whole: a tick on a large
 * observation costs its changed node, and untouched subtrees keep their identity for downstream equality checks.
 * Data this reader cannot conform is reported and left out of the view; throws only when the delta does not fit the
 * held wire value, and the holder resyncs.
 */
export function applyWorkspaceObservationDelta(held: HeldWorkspaceObservation, delta: ObservationDelta,
  onConform?: ConformanceReport): HeldWorkspaceObservation {
  const shape = workspaceObservationShape(held.view.kind);
  if (held.view.kind !== "appState") return applyObservationDelta(held, delta, shape, onConform);
  // App state rows reference each other; only a whole pass finds rows a change orphaned.
  const wire = applyObservationWire(held.wire, delta, shape);
  const conformed = conformWorkspaceObservation(wire);
  const discardedPaths = conformed.success ? conformed.discardedPaths : [...conformed.discardedPaths, []];
  if (conformed.repairedPaths.length || discardedPaths.length) onConform?.({ repairedPaths: conformed.repairedPaths, discardedPaths });
  return { wire, view: conformed.success ? conformed.data : held.view };
}

export function applyDaemonWorkspaceObservationDelta(held: HeldDaemonWorkspaceObservation, delta: ObservationDelta,
  onConform?: ConformanceReport): HeldDaemonWorkspaceObservation {
  return applyObservationDelta(held, delta, daemonObservationShape(held.view.kind), onConform);
}

export function describeObservationRepairs(paths: readonly PropertyKey[][]) {
  return paths.slice(0, 5).map(path => path.map(String).join(".") || "<root>").join(", ")
    .concat(paths.length > 5 ? ` (+${paths.length - 5} more)` : "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, 1_000);
}
