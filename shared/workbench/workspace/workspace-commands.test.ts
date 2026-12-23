/*
 * No exports. Protect installation-routed global settings from requiring a project folder, and forward requests
 * (current and legacy pin/set) passing the workspace thread mutation check.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DaemonIdSchema } from "../identity";
import { WorkspaceCommandSchema, WorkspaceThreadMutationSchema } from "./workspace-commands";

test("forward requests pass the thread mutation check, including legacy pin/set", () => {
  const target = { projectId: "project", threadId: "thread" };
  const current = WorkspaceThreadMutationSchema.parse({ ...target, method: "workbench/thread-state/forward/set", forwarded: true });
  const legacy = WorkspaceThreadMutationSchema.parse({ ...target, method: "workbench/thread-state/pin/set", pinned: false });
  assert.deepEqual(current, { ...target, method: "workbench/thread-state/forward/set", forwarded: true });
  assert.deepEqual(legacy, { ...target, method: "workbench/thread-state/forward/set", forwarded: false });
});

test("global sandbox settings target a daemon installation without inventing a folder", () => {
  const scope = { kind: "installation", daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001") };
  assert.equal(WorkspaceCommandSchema.safeParse({
    method: "sandbox-network/read", params: {}, scope,
  }).success, true);
  assert.equal(WorkspaceCommandSchema.safeParse({
    method: "sandbox-network/update",
    params: { provider: "codex", enabled: true, scope: "global" },
    scope,
  }).success, true);
  assert.equal(WorkspaceCommandSchema.safeParse({
    method: "project/tree/refresh", params: {}, scope,
  }).success, false);
});
