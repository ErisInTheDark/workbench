/* Exports: none; protects additive checkout version fields across older peers and base-shape projection. */
import assert from "node:assert/strict";
import test from "node:test";
import { PredictedInstallationUpdateSchema, toBaseInstallationUpdate } from "./installation-update-prediction.ts";
import { conformToZodSchema } from "./zod-schema-conformer.ts";

const base = {
  state: "available", reason: null, upstream: "origin/main", behind: 2, ahead: 0, conflicts: [],
  lockfileChanged: false, checkedAt: 1, projectId: null, failure: null,
} as const;

test("an older daemon's update without a checkout version conforms unchanged", () => {
  const conformed = conformToZodSchema(PredictedInstallationUpdateSchema, base);
  assert.ok(conformed.success);
  assert.deepEqual(conformed.data, base);
  assert.deepEqual(conformed.repairedPaths, []);
});

test("checkout head and version survive conformance and stay out of the base update", () => {
  const head = "a".repeat(40);
  const conformed = conformToZodSchema(PredictedInstallationUpdateSchema, {
    ...base, head, version: 2620, incomingPaths: [], predictedScopes: [],
  });
  assert.ok(conformed.success);
  assert.equal(conformed.data.head, head);
  assert.equal(conformed.data.version, 2620);
  assert.deepEqual(conformed.repairedPaths, []);
  assert.deepEqual(toBaseInstallationUpdate(conformed.data), base);

  const unknown = conformToZodSchema(PredictedInstallationUpdateSchema, { ...base, head: null, version: null });
  assert.ok(unknown.success);
  assert.equal(unknown.data.head, null);
  assert.equal(unknown.data.version, null);
});
