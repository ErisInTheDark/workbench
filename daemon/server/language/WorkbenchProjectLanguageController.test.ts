/*
 * No production exports. Protects language session lifetime: one per project, kept while observed and through an idle grace.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import type { LanguageDocumentFact } from "workbench-shared/workbench/language/project-language";

import WorkbenchProjectDocumentController from "./WorkbenchProjectDocumentController";
import WorkbenchProjectLanguageController, { type LanguageSessionPort } from "./WorkbenchProjectLanguageController";

function harness({ resolve = true } = {}) {
  const sessions: { projectId: string; observed: string[]; disposed: boolean }[] = [];
  const timers: (() => void)[] = [];
  const fact: LanguageDocumentFact = { status: { phase: "running", message: null }, version: 1, draft: false, diagnostics: [], refreshRevision: 0 };
  const controller = new WorkbenchProjectLanguageController({
    resolveProjectById: async projectId => {
      if (!resolve) throw new Error("gone");
      return { id: ProjectIdSchema.parse(projectId), kind: "git", root: "/r", rootPath: "/r", roots: [] };
    },
    documents: new WorkbenchProjectDocumentController({ read: async () => null, write: async () => null, rename: async () => {} }, () => {}),
    copiesRoot: "/copies",
    log: () => {},
    createSession: project => {
      const record = { projectId: project.id, observed: [] as string[], disposed: false };
      sessions.push(record);
      const session: LanguageSessionPort = {
        start: () => {}, restart: async () => {}, restartServers: async () => {},
        dispose: async () => { record.disposed = true; },
        observe: filePath => { record.observed.push(filePath); return () => { record.observed.splice(record.observed.indexOf(filePath), 1); }; },
        fact: () => fact,
        request: async () => { throw new Error("unused"); },
      };
      return session;
    },
    setTimer: run => { timers.push(run); return () => { timers.splice(timers.indexOf(run), 1); }; },
  });
  const opened = (handle: { read(): LanguageDocumentFact }) => new Promise<LanguageDocumentFact>(resolve => queueMicrotask(() =>
    setImmediate(() => resolve(handle.read()))));
  return { controller, sessions, timers, opened };
}

test("documents of one project share its session, which stops only after the idle grace", async () => {
  const { controller, sessions, timers, opened } = harness();
  const a = controller.observe("p", "a.ts", () => {});
  const b = controller.observe("p", "b.ts", () => {});
  assert.equal((await opened(a)).status.phase, "running");
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0]!.observed, ["a.ts", "b.ts"]);

  a.release();
  b.release();
  assert.deepEqual(sessions[0]!.observed, []);
  assert.equal(timers.length, 1);
  assert.equal(sessions[0]!.disposed, false);

  const again = controller.observe("p", "a.ts", () => {});
  await opened(again);
  assert.equal(timers.length, 0, "a new observer cancels the idle stop");
  assert.equal(sessions.length, 1);

  again.release();
  timers[0]!();
  await opened(again);
  assert.equal(sessions[0]!.disposed, true);
  await opened(controller.observe("p", "a.ts", () => {}));
  assert.equal(sessions.length, 2, "an observer after the stop gets a fresh session");
});

test("a project that cannot be resolved reads as failed, and the next observer asks again", async () => {
  const { controller, opened } = harness({ resolve: false });
  const handle = controller.observe("p", "a.ts", () => {});
  assert.deepEqual((await opened(handle)).status, { phase: "failed", message: "gone" });
  await assert.rejects(controller.request("p", "a.ts", { feature: "focus" }), /Observe the document/u);
});
