/* No production exports. Protect addressed feedback lifecycle visibility, planned-claim intersection status states, idle auto-open priority, questionnaire auto-open order and a proposal acceptance wait holding the arc panel open. */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { WorkbenchThreadSidebarStore } from "workbench-shared/types";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import {
  projectWorkbenchThreadClaimIntersections, type WorkbenchThreadLifecycle, type WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-state";
import ThreadStore, { EMPTY_THREAD_STORE_STATE, type ThreadStoreActions } from "../../../workbench/thread/ThreadStore";
import WorkbenchClientContext from "../workbench-client-context";
import type { WorkbenchClientController } from "../workbench-client-context";
import ThreadStatusArea, { getThreadStatusAttention } from "./ThreadStatusArea";

function render(lifecycle: WorkbenchThreadLifecycle) {
  return renderToStaticMarkup(createElement(WorkbenchClientContext.Provider, {
    value: { controls: null, mounted: null },
  }, createElement(ThreadStatusArea, {
    gitArc: null,
    liveVerb: null,
    skills: null,
    threadId: "thread",
    threadLifecycle: lifecycle,
    todos: { count: 0, feedbackCount: 1, goalSet: false, renderPanel: () => null },
    vis: null,
  })));
}

test("working and completed threads both expose their addressed feedback count", () => {
  const working = render({
    agent: { agentStatus: "working" },
    kind: "working",
    reason: "acceptedIntent",
    settled: false,
  });
  const completed = render({ kind: "completed", reason: "providerInactive", settled: false });
  assert.match(working, />1<\/span>/u);
  assert.match(completed, />1<\/span>/u);
});

test("idle auto-open prefers proposals, then required todos or feedback, then dirty claims", () => {
  const idle: Parameters<typeof getThreadStatusAttention>[0] = {
    dirtyClaimedPaths: null, feedbackCount: 0, pendingProposalIds: [], requiredTodoCount: 0, waitingForProposalAcceptance: false,
  };
  const panel = (work: Partial<typeof idle>) => getThreadStatusAttention({ ...idle, ...work })?.panel ?? null;

  assert.equal(panel({}), null);
  assert.equal(panel({ dirtyClaimedPaths: ["a.ts"] }), "arc");
  assert.equal(panel({ dirtyClaimedPaths: ["a.ts"], feedbackCount: 1 }), "todos");
  assert.equal(panel({ dirtyClaimedPaths: ["a.ts"], requiredTodoCount: 1 }), "todos");
  assert.equal(panel({ pendingProposalIds: ["p"], requiredTodoCount: 1, feedbackCount: 1, dirtyClaimedPaths: ["a.ts"] }), "arc");
  // Falling from proposals to dirty claims keeps the arc panel but is new work, so it gets a new key.
  assert.notEqual(
    getThreadStatusAttention({ ...idle, pendingProposalIds: ["p"], dirtyClaimedPaths: ["a.ts"] })?.key,
    getThreadStatusAttention({ ...idle, dirtyClaimedPaths: ["a.ts"] })?.key,
  );
});

test("a proposal acceptance wait holds its proposal panel open beside a running turn", () => {
  const idle: Parameters<typeof getThreadStatusAttention>[0] = {
    dirtyClaimedPaths: null, feedbackCount: 0, pendingProposalIds: [], requiredTodoCount: 0, waitingForProposalAcceptance: false,
  };
  assert.equal(getThreadStatusAttention({ ...idle, pendingProposalIds: ["p"], waitingForProposalAcceptance: true })?.whileBusy, true);
  assert.equal(getThreadStatusAttention({ ...idle, pendingProposalIds: ["p"] })?.whileBusy, undefined);
  // The wait alone decides nothing: without pending proposals there is no panel to keep open.
  assert.equal(getThreadStatusAttention({ ...idle, waitingForProposalAcceptance: true }), null);
});

test("background questionnaires open beside the running turn unless it waits on proposals; kept ones open only after everything else", () => {
  const idle: Parameters<typeof getThreadStatusAttention>[0] = {
    dirtyClaimedPaths: null, feedbackCount: 0, pendingProposalIds: [], requiredTodoCount: 0, waitingForProposalAcceptance: false,
  };
  const background = getThreadStatusAttention({ ...idle, backgroundQuestionnaireKeys: ["q1"], pendingProposalIds: ["p"] });
  assert.deepEqual([background?.panel, background?.whileBusy], ["questions", true]);
  assert.equal(getThreadStatusAttention({
    ...idle, backgroundQuestionnaireKeys: ["q1"], pendingProposalIds: ["p"], waitingForProposalAcceptance: true,
  })?.panel, "arc");
  assert.notEqual(
    getThreadStatusAttention({ ...idle, backgroundQuestionnaireKeys: ["q1"] })?.key,
    getThreadStatusAttention({ ...idle, backgroundQuestionnaireKeys: ["q1", "q2"] })?.key,
    "a new question reopens a panel the user closed",
  );
  assert.equal(getThreadStatusAttention({ ...idle, keptQuestionnaireKeys: ["q1"], dirtyClaimedPaths: ["a.ts"] })?.panel, "arc");
  const kept = getThreadStatusAttention({ ...idle, keptQuestionnaireKeys: ["q1"] });
  assert.deepEqual([kept?.panel, kept?.whileBusy], ["questions", undefined]);
});

type ThreadEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>;

const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
const ownerLocation = {
  daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(crypto.randomUUID()),
  projectId,
};

function planThread(threadId: string, gitArc: ThreadEntry["gitArc"], gitArcPlan: ThreadEntry["gitArcPlan"]): ThreadEntry {
  return {
    activityAt: 10,
    entryKind: "thread",
    gitArc,
    gitArcPlan,
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "questionnaire:plan", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: threadId,
  };
}

const planOwner = planThread("thread", null, {
  checkpointCommit: "a".repeat(40),
  intentDescription: "",
  intentName: "questionnaire plan",
  scopePaths: ["app/feature"],
  updatedAt: "2026-10-13T00:00:00.000Z",
});
const activeOwner = planThread("active owner", {
  checkpointCommit: "b".repeat(40),
  claimedPaths: ["app/feature/card.tsx"],
  intentDescription: "",
  intentName: "active work",
  phase: "active",
  proposals: [],
  updatedAt: "2026-10-13T00:00:00.000Z",
}, null);

function renderPlanStatus(active: boolean, liveVerb: string | null = null) {
  const snapshot = {
    entries: active ? [planOwner, activeOwner] : [planOwner],
    error: null,
    freshness: "fresh" as const,
    projectId,
    revision: 1,
  };
  const sidebar = {
    getLocationSnapshot: () => snapshot,
    getProjectSnapshot: () => snapshot,
    getProjectThreadSidebars: () => ({ projects: [snapshot] }),
    getSnapshot: () => null,
    subscribe: () => () => undefined,
  } satisfies WorkbenchThreadSidebarStore;
  // The thread observation computes intersections where every thread's claim paths live.
  const store = new ThreadStore(projectId, { kind: "provider", threadId: planOwner.threadId }, publish => {
    publish({ summary: { ...EMPTY_THREAD_STORE_STATE.summary, status: "ready", entry: planOwner,
      claimIntersections: projectWorkbenchThreadClaimIntersections(snapshot.entries, planOwner.threadId) } });
    return { feed: "observed", actions: {} as ThreadStoreActions, acquire: () => () => {}, recover: async () => {}, dispose: () => {} };
  });
  const client = {
    controls: null,
    mounted: {
      getThreadStore: () => store,
      threadOwnerFor: () => ({
        ...ownerLocation,
        displayPath: "project",
        hostname: "local",
        rootPath: "C:/workspace",
      }),
      threadSidebar: sidebar,
    },
  } as unknown as WorkbenchClientController;
  return renderToStaticMarkup(createElement(WorkbenchClientContext.Provider, {
    value: client,
  }, createElement(ThreadStatusArea, {
    gitArc: null,
    liveVerb,
    skills: null,
    threadId: "thread",
    threadLifecycle: planOwner.lifecycle,
    todos: null,
    vis: null,
  })));
}

test("planned scope status distinguishes active intersections from clear scope and yields to live activity", () => {
  const active = renderPlanStatus(true);
  assert.match(active, /data-thread-plan-intersection-status="active"/u);
  assert.match(active, /aria-haspopup="dialog"/u);

  const clear = renderPlanStatus(false);
  assert.match(clear, /data-thread-plan-intersection-status="clear"/u);
  assert.match(clear, /aria-haspopup="dialog"/u);

  const live = renderPlanStatus(false, "Reading");
  assert.doesNotMatch(live, /data-thread-plan-intersection-status=/u);
});
