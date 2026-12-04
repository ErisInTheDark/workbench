/*
 * Exports: none.
 * Tests: missing new-thread defaults inherit only the newest eligible folder selection.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchComposerProfile, WorkbenchComposerProfileTargetSelection, WorkbenchComposerSettings } from "workbench-shared/types";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import WorkbenchPresentationClient from "./WorkbenchPresentationClient";
import { createComposerProfileTargetPersistence } from "./composer-profile-api";
import { createWorkspaceClientFixture } from "../app/workspace-client-fixture";

test("new folders use the latest same-daemon project default without replacing their own", async context => {
  const daemonId = DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2029");
  const peerId = DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2030");
  const logicalId = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981001");
  const otherLogicalId = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981002");
  const target = (projectId: string, id = daemonId) => ({ daemonId: id, projectId: ProjectIdSchema.parse(projectId) });
  const settings = (model: string): WorkbenchComposerSettings => ({
    agentPath: null, harness: "codex", model,
    reasoningEffort: null, serviceTier: null, contextWindowTokens: null,
  });
  const selection = (model: string): WorkbenchComposerProfileTargetSelection =>
    ({ kind: "custom", settings: settings(model) });
  const locations = [
    { target: target("destination", peerId), logicalProjectId: otherLogicalId },
    { target: target("destination"), logicalProjectId: logicalId },
    { target: target("older"), logicalProjectId: logicalId },
    { target: target("newer"), logicalProjectId: logicalId },
    { target: target("different-project"), logicalProjectId: otherLogicalId },
    { target: target("peer", peerId), logicalProjectId: logicalId },
  ].map((item) => ({ ...item, identityKey: "remote://example.test/repo", name: item.target.projectId, rootPath: `C:/${item.target.projectId}` }));
  const snapshot: PresentationSnapshot = {
    revision: 20, daemons: [], projects: [], locations,
    defaults: [
      { target: target("older"), revision: 3, selection: selection("older") },
      { target: target("newer"), revision: 6, selection: selection("newer") },
      { target: target("different-project"), revision: 9, selection: selection("wrong-project") },
      { target: target("peer", peerId), revision: 10, selection: selection("wrong-daemon") },
    ],
    drafts: [], folders: [], members: [], divergences: [], sourceMappings: [],
  };
  const connection = createWorkspaceClientFixture();
  const socket = await connection.open();
  const presentation = new WorkbenchPresentationClient({ workspace: connection.workspace });
  context.after(() => { presentation.dispose(); connection.dispose(); });
  presentation.start();
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "presentation");
  let revision = 0;
  const publish = () => socket.observation(query, {
    kind: "presentation", phase: "current", failure: null, data: { ...snapshot, revision: ++revision },
  }, revision);
  publish();
  let own: WorkbenchComposerProfileTargetSelection | null = null;
  let profiles: WorkbenchComposerProfile[] = [];
  const daemon = new WorkbenchDaemonClient({
    request: async <TResponse>(method: string) => (method === "profiles/target/read"
      ? { selection: own } : { profiles }) as TResponse,
  });
  const persistence = createComposerProfileTargetPersistence(daemon, presentation, daemonId);
  const slot = { kind: "new-thread" as const, projectId: ProjectIdSchema.parse("destination") };
  assert.deepEqual(await persistence.read(slot), selection("newer"));
  own = selection("own");
  assert.deepEqual(await persistence.read(slot), own);
  own = null;
  snapshot.defaults[1]!.selection = { kind: "profile", profileId: "saved", settings: settings("newer") };
  publish();
  assert.deepEqual(await persistence.read(slot), { kind: "custom", settings: settings("newer") },
    "a borrowed default whose profile this daemon lacks keeps its settings as Custom");
  profiles = [{ ...settings("newer"), id: "saved", name: "saved", createdAt: 1, updatedAt: 1 }];
  assert.deepEqual(await persistence.read(slot), snapshot.defaults[1]!.selection,
    "a profile remains linked across folders on its daemon");
  const ownDefault = { kind: "profile" as const, profileId: "missing", settings: settings("own") };
  snapshot.defaults.push({ target: target("destination"), revision: 1, selection: ownDefault });
  publish();
  assert.deepEqual(await persistence.read(slot), ownDefault,
    "an exact folder's app default is returned as saved");
  presentation.dispose();
});
