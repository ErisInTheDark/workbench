/*
 * Exports:
 * - No production exports; tests prove specialized wb MCP operations enter the existing dedicated renderers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cloneElement, createElement, Fragment, isValidElement, useContext, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchThreadSidebarStore } from "workbench-shared/types";
import { createGitArcFailureFromError, createGitArcOperationRejected, describeGitArcFailure, formatGitArcFailureReceipt, type GitArcFailure } from "workbench-shared/workbench/git/git-arc-failures";
import { GitArcRejectionError, gitArcRejectionIssue } from "workbench-shared/workbench/git/git-arc-rejections";
import { getWorkbenchMcpCommandRoute } from "../../../workbench/thread/thread-command-matchers";
import { projectWorkbenchThreadClaimIntersections, type WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import ThreadStore, { EMPTY_THREAD_STORE_STATE, type ThreadStoreActions } from "../../../workbench/thread/ThreadStore";
import WorkbenchClientProvider from "../WorkbenchClientProvider";
import type { WorkbenchClientController } from "../workbench-client-context";
import ProjectFactsStore from "../../../workbench/project/ProjectFactsStore";
import { NO_PROJECT_SELECTION } from "../../../workbench/project/project-selection";
import WorkbenchProjectNavigation from "../../../workbench/navigation/workbench-project-navigation";
import WorkbenchContextMenuProvider from "../WorkbenchContextMenuProvider";
import ThreadGitArcPresentationContext, { type ThreadGitArcPresentation } from "./ThreadGitArcPresentationContext";
import ThreadFeedbackCommandItem from "./ThreadFeedbackCommandItem";
import ThreadWorkbenchCommandItem from "./ThreadWorkbenchCommandItem";
import ContextualProjectProvider from "../ContextualProjectProvider";
import ThreadGitArcItem from "./ThreadGitArcItem";
import ThreadGitArcCardBody from "./ThreadGitArcCardBody";
import ThreadGitArcProposalItem from "./ThreadGitArcProposalItem";
import ThreadGitArcWaitItem from "./ThreadGitArcWaitItem";
import { buildGitArcCard } from "./thread-git-arc-card";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import type { WorkbenchFeedbackItem } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { createFakeStatsWorkspace, TEST_STATS_THREAD_LOCATION, testFeedbackItem, testFeedbackReportSection } from "../stats/stats-test-store";
import { WorkbenchStatsProvider } from "../stats/use-stats";
import WorkbenchStatsStore from "../stats/WorkbenchStatsStore";

const pendingFacts = { getSnapshot: () => ({ phase: "pending" as const, failure: null, value: null }), release: () => {} };

type McpItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

/** A Git arc card's line followed by the real body it opens into, derived from the same props the card received. */
function OpenedGitArcCard(props: ComponentProps<typeof ThreadGitArcItem>) {
  const presentation = useContext(ThreadGitArcPresentationContext);
  const card = buildGitArcCard({
    asRunStep: false, currentPlan: presentation?.gitArcPlan ?? null, editResult: props.editResult ?? null,
    failureReason: props.failureReason ?? null, intent: props.commandIntent, interruptedBySteer: props.interruptedBySteer ?? false,
    name: props.name ?? null, outcome: props.outcome, receipt: props.receipt, restackResult: props.restackResult ?? null,
    statusFacts: props.statusFacts, statusOutput: props.statusOutput, typedFailure: props.typedFailure ?? null,
  });
  return createElement(Fragment, null,
    createElement(ThreadGitArcItem, props),
    createElement(ThreadGitArcCardBody, {
      card, editResult: props.editResult ?? null, operationDetails: props.operationDetails,
      statusIncomplete: props.statusIncomplete ?? false, statusOutput: props.statusOutput,
    }),
  );
}

// Detail assertions open the card: feedback through its disclosure, Git arc cards through their real body.
function OpenedSpecialized(props: ComponentProps<typeof ThreadWorkbenchCommandItem>) {
  const rendered = ThreadWorkbenchCommandItem(props);
  if (isValidElement<ComponentProps<typeof ThreadFeedbackCommandItem>>(rendered) && rendered.type === ThreadFeedbackCommandItem) {
    return cloneElement(rendered, { defaultOpen: true });
  }
  // Settled waits and proposals wrap a plain Git arc card.
  const card = isValidElement<ComponentProps<typeof ThreadGitArcWaitItem>>(rendered) && rendered.type === ThreadGitArcWaitItem
    ? ThreadGitArcWaitItem(rendered.props)
    : isValidElement<ComponentProps<typeof ThreadGitArcProposalItem>>(rendered) && rendered.type === ThreadGitArcProposalItem
      ? ThreadGitArcProposalItem(rendered.props)
      : rendered;
  if (!isValidElement<ComponentProps<typeof ThreadGitArcItem>>(card) || card.type !== ThreadGitArcItem) return card;
  return createElement(OpenedGitArcCard, card.props);
}

test("an opened feedback call shows the report stored under its acknowledged id", () => {
  const stats = statsWithReport(testFeedbackItem());
  const html = renderFeedback({
    category: "bug",
    channel: "wb",
    report: "Queue declarations vanished after reload.",
    title: "Queues vanish after reload",
  }, stats);
  assert.match(html, /Reported/u);
  // The line names the stored report once, so the opened body never repeats its title.
  assert.equal(html.match(/Stored report title/gu)?.length, 1);
  assert.match(html, /Stored report text\./u);
  assert.match(html, /gpt-5\.6/u);
  assert.match(html, />Archive</u);
  assert.match(html, />Resolve</u);
  assert.doesNotMatch(html, /Recorded wb\/bug feedback|&quot;channel&quot;/u);
});

test("historical feedback without a title summarises with a placeholder until its stored report names it", () => {
  const html = renderFeedback({ category: "bug", channel: "wb", report: "Queue declarations vanished after reload." }, statsWithReport(null));
  assert.match(html, /Feedback report/u);
  assert.match(renderFeedback({ category: "bug", channel: "wb", report: "Queue declarations vanished after reload." }, statsWithReport(testFeedbackItem())), /Stored report title/u);
});

test("a feedback call whose stored report is gone shows what it filed", () => {
  const stats = statsWithReport(null);
  const html = renderFeedback({
    category: "bug",
    channel: "wb",
    report: "Queue declarations vanished after reload.",
    title: "Queues vanish after reload",
  }, stats);
  assert.match(html, /Queue declarations vanished after reload\./u);
  assert.match(html, /since been deleted/u);
});

test("status uses the dedicated card without inventing paths for count-only groups", () => {
  const html = renderSpecialized(makeItem("git_arc_status", {}, "Dirty claims: changed-evidence.ts\nClean claims: 8"));
  assert.match(html, /changed-evidence\.ts/u);
  assert.match(html, /8/u);
});

test("empty status remains a successful status card", () => {
  const html = renderSpecialized(makeItem("git_arc_status", {}, ""));
  assert.match(html, /data-thread-git-arc-card="status"/u);
  assert.doesNotMatch(html, /Status output could not be read/u);
});

test("clean claim loss keeps paths without empty comparison noise", () => {
  const html = renderSpecialized(makeItem("git_arc_status", {}, "Lost claims: clean-evidence.ts"));
  assert.match(html, /clean-evidence\.ts/u);
  assert.doesNotMatch(html, /No changes since claim loss|Status output could not be read/u);
});

test("restored status renders intersecting commits and rebaseline guidance", () => {
  const output = [
    "Restored claims: restored-evidence.ts",
    `Intersecting commits before restore: ${"a".repeat(40)} interim-evidence`,
    "Arc restored: checkpoint rebased to current HEAD; inspect the restored diff and resolve any conflict markers before continuing.",
  ].join("\n");
  const html = renderSpecialized(makeItem("git_arc_status", {}, output));
  assert.match(html, /restored-evidence\.ts/u);
  assert.match(html, /interim-evidence/u);
  assert.match(html, /checkpoint rebased to current HEAD/u);
  assert.doesNotMatch(html, /Status output could not be read/u);
});

test("compact claim updates show actual changes rather than attempted or unchanged paths", () => {
  for (const tool of ["git_arc_claims", "git_plan_claims", "git_plan_start"]) {
    const action = tool === "git_arc_claims" ? "claims" : tool === "git_plan_claims" ? "plan" : "start";
    const output = `arc ${action} active\nref ${"a".repeat(40)}\nclaimed-count 40\nadded 1\nadded-evidence.ts\nremoved 1\nremoved-evidence.ts\nend arc`;
    const html = renderSpecialized(makeItem(tool, { inherit: true, addPaths: ["attempted-evidence.ts"] }, output));
    assert.match(html, /added-evidence\.ts/u);
    assert.match(html, /removed-evidence\.ts/u);
    assert.doesNotMatch(html, /attempted-evidence\.ts/u);
    const unchanged = renderSpecialized(makeItem(tool, { inherit: true, addPaths: ["attempted-evidence.ts"] },
      `arc ${action} active\nref ${"a".repeat(40)}\nclaimed-count 40\nunchanged\nend arc`));
    assert.doesNotMatch(unchanged, /attempted-evidence\.ts/u);
    assert.match(unchanged.replace(/<[^>]*>/gu, ""), /40 claimed/u);
  }
});

test("historical update inventories are folded away while explicit scope remains visible", () => {
  for (const action of ["claims", "plan", "scope"]) {
    const output = `arc ${action} active\nref ${"a".repeat(40)}\nclaimed 1\ninventory-evidence.ts\nadded 1\nadded-evidence.ts\nend arc`;
    const html = renderSpecialized(makeItem(action === "plan" ? "git_plan_claims" : `git_arc_${action}`, { inherit: true }, output));
    if (action === "scope") assert.match(html, /inventory-evidence\.ts/u);
    else {
      assert.doesNotMatch(html, /inventory-evidence\.ts/u);
      assert.match(html, /added-evidence\.ts/u);
    }
  }
});

test("typed runtime failures render paths and partial workspace outcomes without diagnostics", () => {
  const failure = {
    ...createGitArcFailureFromError("arcClaims", new GitArcRejectionError({ reason: "unclaimedRemoval", paths: ["unclaimed-evidence.ts"] }, "agent-only-detail --inherit")),
    workspace: { failedRootIds: ["failed-project"], completedRootIds: ["completed-project"], stage: "operation" as const },
  };
  const html = renderSpecialized(makeItem("git_arc_claims", { inherit: true }, formatGitArcFailureReceipt(failure), "failed"));
  assert.match(html, /unclaimed-evidence\.ts/u);
  assert.match(html, /failed-project/u);
  assert.match(html, /completed-project/u);
  assert.doesNotMatch(html, /agent-only-detail|--inherit/u);
});

test("SDK validation renders the typed reason rather than its diagnostic", () => {
  const rejection = { reason: "conflictingProposalTargets" as const };
  const issue = gitArcRejectionIssue(rejection, "agent-only-detail --amend --replace");
  const output = `MCP error -32602: Input validation error: Invalid arguments for tool git_arc_propose: ${JSON.stringify([issue])}`;
  const html = renderSpecialized(makeItem("git_arc_propose", { amend: true, replace: "other" }, output, "failed"));
  const expected = describeGitArcFailure(createGitArcFailureFromError("proposalCreate", new GitArcRejectionError(rejection))).message;
  const encoded = renderToStaticMarkup(createElement("span", null, expected)).slice(6, -7);
  assert.ok(html.includes(encoded));
  assert.doesNotMatch(html, /agent-only-detail|--amend|--replace/u);
});

function makeItem(
  tool: string,
  argumentsValue: McpItem["arguments"],
  output: string,
  status: McpItem["status"] = "completed",
  server: "wb" | "wbex" = "wbex",
): McpItem {
  return {
    appContext: null,
    arguments: argumentsValue,
    durationMs: 12,
    error: null,
    id: `mcp-${tool}`,
    pluginId: null,
    readOnlyHint: false,
    result: { _meta: null, content: [{ type: "text", text: output }], structuredContent: null },
    server,
    status,
    tool,
    type: "mcpToolCall",
  };
}

test("a typed steer interruption is not shown as a Git failure", () => {
  const item = makeItem("git_arc_wait", {}, "", "failed");
  item.result!.structuredContent = { kind: "interruptedBySteer", version: 1 };
  const html = renderSpecialized(item);
  assert.match(html, /Interrupted by your steer/u);
  assert.doesNotMatch(html, /data-thread-git-arc-failure|Failed to start/u);
  const oldItem = makeItem("git_arc_wait", {}, "", "failed");
  assert.match(renderSpecialized(oldItem), /data-thread-git-arc-failure="operationRejected"/u);
});

test("an interrupted subagent wait reads as a plain completed wait, keeping its agent-facing text out of the row", () => {
  // Older items failed with no text; newer ones complete with text meant only for the agent.
  for (const [status, output] of [["failed", ""], ["completed", "Wait interrupted: a new message arrived for this thread."]] as const) {
    const item = makeItem("subagent_wait", { names: ["momo"] }, output, status);
    item.result!.structuredContent = { kind: "interruptedBySteer", version: 1 };
    const html = renderSpecialized(item);
    assert.match(html, /Waited for /u);
    assert.doesNotMatch(html, /Failed waiting for|steer|Wait interrupted|interruptedBySteer/u);
  }
});

test("damaged typed status preserves valid siblings without parsing text", (context) => {
  const warnings: string[] = [];
  context.mock.method(console, "error", (message: string) => { warnings.push(message); });
  const item = makeItem("git_arc_status", {}, "Dirty claims: text-should-not-win.ts");
  item.result!.structuredContent = {
    kind: "success", version: 1, receipt: null, changes: [], diff: null,
    status: { dirtyClaims: "invalid count", cleanClaims: ["kept.ts"] },
  };
  const html = renderSpecialized(item);
  assert.match(html, /kept\.ts/u);
  assert.match(html, /Some status facts are unavailable/u);
  assert.doesNotMatch(html, /text-should-not-win\.ts|invalid count/u);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /invalid count|kept\.ts/u);
});

test("typed Git failure wins over misleading output text and provider status", () => {
  const item = makeItem("git_arc_start", {}, "Everything worked", "completed");
  item.result!.structuredContent = {
    kind: "failure", version: 1,
    failure: createGitArcOperationRejected("arcStart", "actual failure"),
  };
  const html = renderSpecialized(item);
  assert.match(html, /Failed to start/u);
  assert.match(html, /data-thread-git-arc-failure="operationRejected"/u);
  assert.doesNotMatch(html, /Everything worked/u);
});

test("unknown typed outcome cannot turn failed Git work into success", (context) => {
  const warnings: string[] = [];
  context.mock.method(console, "error", (message: string) => { warnings.push(message); });
  const item = makeItem("git_arc_start", {}, "Started successfully", "failed");
  item.result!.structuredContent = { kind: "unrecognised", version: 1 };
  const html = renderSpecialized(item);
  assert.match(html, /data-thread-git-arc-failure="operationRejected"/u);
  assert.doesNotMatch(html, /Started successfully/u);
  assert.equal(warnings.length, 1);
});

test("future typed result versions are not repaired into the current contract", (context) => {
  const warnings: string[] = [];
  context.mock.method(console, "error", (message: string) => { warnings.push(message); });
  const item = makeItem("git_arc_status", {}, "Dirty claims: text-should-not-win.ts");
  item.result!.structuredContent = { kind: "success", version: 2, status: { dirtyClaims: ["future.ts"] } };
  const html = renderSpecialized(item);
  assert.match(html, /data-thread-git-arc-failure="operationRejected"/u);
  assert.doesNotMatch(html, /future\.ts|text-should-not-win\.ts/u);
  assert.equal(warnings.length, 1);
});

const defaultOwnerLocation = {
  daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(crypto.randomUUID()),
  projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
};

function createClient(
  store: WorkbenchThreadSidebarStore | null,
  ownerLocation: { daemonId: ReturnType<typeof fixtureIdentitySchemas.DaemonIdSchema.parse>;
    projectId: ReturnType<typeof fixtureIdentitySchemas.ProjectIdSchema.parse> } = defaultOwnerLocation,
): WorkbenchClientController {
  const sourceStore = store && {
    ...store,
    getLocationSnapshot: store.getLocationSnapshot
      ?? ((location: typeof ownerLocation) => store.getProjectSnapshot(location.projectId)),
  };
  return {
    controls: null,
    mounted: store ? {
      networkClient: {} as NonNullable<WorkbenchClientController["mounted"]>["networkClient"],
      files: {} as NonNullable<WorkbenchClientController["mounted"]>["files"],
      presentationClient: {} as NonNullable<WorkbenchClientController["mounted"]>["presentationClient"],
      workspace: {} as NonNullable<WorkbenchClientController["mounted"]>["workspace"],
      voice: { settings: { subscribe: () => () => {}, enabled: false } } as unknown as NonNullable<WorkbenchClientController["mounted"]>["voice"],
      projectFileIndexStore: {} as NonNullable<WorkbenchClientController["mounted"]>["projectFileIndexStore"],
      projectFacts: new ProjectFactsStore({ observe: () => pendingFacts }, () => {}),
      projectSelection: { getSnapshot: () => NO_PROJECT_SELECTION, subscribe: () => () => {} },
      // Intersection cards lease the thread observation, which the daemon fills from the project's full entries.
      getThreadStore: (projectId, target) => new ThreadStore(projectId, target, publish => {
        const entries = (sourceStore!.getLocationSnapshot!(ownerLocation)?.entries ?? []) as WorkbenchThreadSidebarEntry[];
        const threadId = target.kind === "draft" ? "" : target.threadId;
        const entry = entries.find(candidate => candidate.entryKind !== "draft" && candidate.threadId === threadId);
        publish({ summary: { ...EMPTY_THREAD_STORE_STATE.summary, status: entry ? "ready" : "loading",
          entry: entry && entry.entryKind !== "draft" ? entry : null,
          claimIntersections: entry && entry.entryKind !== "draft" ? projectWorkbenchThreadClaimIntersections(entries, entry.threadId) : null } });
        return { feed: "observed", actions: {} as ThreadStoreActions, acquire: () => () => {}, recover: async () => {}, dispose: () => {} };
      }),
      threadOwnerFor: () => ({
        ...ownerLocation, hostname: "local", rootPath: "/project", displayPath: "project",
      }),
      retainThreadOwner: () => () => undefined,
      locationOwnerFor: location => ({ ...location, hostname: "local", rootPath: "/project", displayPath: "project" }),
      threadDraftIdentityFor: () => null,
      threadContextFor: () => null,
      launchContextFor: () => null,
      draftContextFor: () => null,
      draftLocationFor: () => null,
      selectBrowseLocation: async () => undefined,
      refreshInstallationProjects: async () => { throw new Error("Unused by this test."); },
      navigation: {} as NonNullable<WorkbenchClientController["mounted"]>["navigation"],
      projectNavigator: new WorkbenchProjectNavigation([], [], [], () => ownerLocation),
      routeIntents: {} as NonNullable<WorkbenchClientController["mounted"]>["routeIntents"],
      controls: {} as NonNullable<WorkbenchClientController["mounted"]>["controls"],
      dispose: () => undefined,
      threadRuntime: {} as NonNullable<WorkbenchClientController["mounted"]>["threadRuntime"],
      threadSidebar: sourceStore!,
      threadTextPresentation: {} as NonNullable<WorkbenchClientController["mounted"]>["threadTextPresentation"],
      projectSourceErrors: { getSnapshot: () => "", subscribe: () => () => undefined },
      subscribeChanges: () => () => undefined,
    } : null,
  };
}

function renderSpecialized(
  item: McpItem,
  presentation: ThreadGitArcPresentation | null = null,
  store: WorkbenchThreadSidebarStore | null = null,
  openDetails = true,
  ownerLocation: Parameters<typeof createClient>[1] = defaultOwnerLocation,
  stats = new WorkbenchStatsStore(null),
) {
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  assert.equal(route?.kind, "specialized");
  if (!route || route.kind !== "specialized") throw new Error("Expected specialized wb route.");
  return renderToStaticMarkup(createElement(
    WorkbenchClientProvider,
    {
      children: createElement(
        WorkbenchStatsProvider,
        { value: stats },
        createElement(
          WorkbenchContextMenuProvider,
          null,
          createElement(
            ThreadGitArcPresentationContext.Provider,
            { value: presentation },
            createElement(ContextualProjectProvider, {
              children: createElement(openDetails ? OpenedSpecialized : ThreadWorkbenchCommandItem, {
                item,
                relatedThreadsById: {},
                renderRecallRecord: () => null,
                route,
                subagentScope: { subagentIdentities: [], subagents: [] },
                threadId: "thread-one",
              }),
              cwd: "C:/workspace",
            }),
          ),
        ),
      ),
      client: createClient(store, ownerLocation),
    },
  ));
}

/** Server rendering never subscribes, so report #53 is leased and its narrowed section published before rendering. */
function statsWithReport(report: WorkbenchFeedbackItem | null) {
  const { open, workspace } = createFakeStatsWorkspace(new Map([["thread-one", TEST_STATS_THREAD_LOCATION]]));
  const stats = new WorkbenchStatsStore(workspace);
  stats.subscribeFeedbackReport({ feedbackId: 53, threadId: "thread-one" }, () => {});
  for (const query of open.values()) query.publish(testFeedbackReportSection(report));
  return stats;
}

function renderFeedback(argumentsValue: McpItem["arguments"], stats: WorkbenchStatsStore) {
  return renderSpecialized(
    makeItem("feedback", argumentsValue, "Recorded wb/bug feedback #53. Thanks."),
    null, null, true, defaultOwnerLocation, stats,
  );
}

function threadEntry(
  threadId: string,
  gitArc: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>["gitArc"] = null,
  gitArcPlan: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>["gitArcPlan"] = null,
): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> {
  return {
    activityAt: 10,
    entryKind: "thread",
    gitArc,
    gitArcPlan,
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: threadId,
  };
}

test("Git MCP operations use the existing Git arc card instead of a simple label", () => {
  const html = renderSpecialized(makeItem("git_arc_claims", { inherit: true, addPaths: ["src/a.ts"] }, ""));

  assert.match(html, /data-thread-git-arc-card="claims"/u);
});

test("multi-root Git MCP plans render root-qualified project paths", () => {
  const html = renderSpecialized(makeItem("git_plan_claims", {
    intentName: "workspace change",
    roots: [
      { adoptPaths: ["src/client.ts"], addPaths: [], rootId: "web" },
      { adoptPaths: [], addPaths: ["src/contract.ts"], rootId: "api" },
    ],
  }, ""));

  assert.match(html, /api:src\/contract\.ts/u);
  assert.match(html, /web:src\/client\.ts/u);
});

test("historical overlap failures keep exact duplicate paths in adoption-only presentation", () => {
  const failure = {
    action: "plan",
    code: "adoptedPathOverlap",
    overlaps: [{ adoptedPath: "src/controller.ts", ordinaryPath: "src/controller.ts" }],
    version: 1,
  } as const;
  const html = renderSpecialized(makeItem("git_plan_claims", {
    adoptPaths: ["src/controller.ts"],
    intentDescription: "",
    intentName: "Restore titles",
    addPaths: ["src/controller.ts"],
  }, `Adopted paths already join the plan scope.\nWorkbench arc failure: ${JSON.stringify(failure)}\n`, "failed"));

  assert.match(html, /data-thread-git-arc-card="plan"/u);
  assert.match(html, /Failed to adopt changes/u);
  assert.doesNotMatch(html, />Failed to plan</u);
  assert.match(html, />Failed to adopt</u);
  assert.match(html, /data-thread-git-arc-failure="adoptedPathOverlap"/u);
  assert.match(html, /Ordinary and adopted plan scopes overlap/u);
  assert.doesNotMatch(html, /Adopted paths already join|Workbench arc failure:/u);
});

test("Git failures hide raw diagnostics from both MCP error and result channels", () => {
  const diagnostic = 'MCP error -32602: [{"message":"agent-only-detail"}] Usage: wb git arc claims --inherit';
  for (const tool of ["git_arc_diff", "git_plan_claims", "git_arc_claims", "git_arc_propose", "git_arc_unrecognised"]) {
    for (const transport of ["error", "text", "receipt"]) {
      const output = transport === "receipt"
        ? formatGitArcFailureReceipt(createGitArcOperationRejected("unknown", diagnostic))
        : diagnostic;
      const item = makeItem(tool, {}, output, "failed");
      if (transport === "error") {
        item.error = { message: diagnostic };
        item.result = null;
      }
      const html = renderSpecialized(item);
      assert.match(html, /data-thread-git-arc-card=/u, `${tool}/${transport}`);
      assert.match(html, /data-thread-git-arc-failure=/u, `${tool}/${transport}`);
      assert.doesNotMatch(html, /agent-only-detail|Usage:|MCP error|-32602/u, `${tool}/${transport}`);
      assert.doesNotMatch(html, /data-thread-checkpoint-card=/u, `${tool}/${transport}`);
    }
  }
});

test("failed waits retain the Git failure boundary", () => {
  const html = renderSpecialized(makeItem("git_arc_wait", {}, "agent-only-detail", "failed"));
  assert.match(html, /data-thread-git-arc-failure=/u);
  assert.doesNotMatch(html, /agent-only-detail/u);
});

test("Git arc waits use live intersections while running and the start card after completion", () => {
  const owner = threadEntry("thread-one", null, {
    checkpointCommit: "a".repeat(40),
    intentDescription: "",
    intentName: "wait plan",
    scopePaths: ["src/feature"],
    updatedAt: "2026-08-28T00:00:00.000Z",
  });
  const blocker = threadEntry("blocking thread", {
    checkpointCommit: "b".repeat(40),
    claimedPaths: ["src/feature/card.tsx"],
    intentDescription: "",
    intentName: "blocking work",
    phase: "active",
    proposals: [],
    updatedAt: "2026-08-28T00:00:00.000Z",
  });
  const snapshot = {
      entries: [owner, blocker],
      error: null,
      freshness: "fresh" as const,
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
      revision: 1,
  };
  const store = {
    getProjectSnapshot: (projectId: string) => projectId === "project" ? snapshot : null,
    getSnapshot: () => null,
    subscribe: () => () => undefined,
  } satisfies WorkbenchThreadSidebarStore;
  const presentation = {
    harness: "codex" as const,
    onOpenThread: () => undefined,
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  };
  const runningHtml = renderSpecialized(
    makeItem("git_arc_wait", { ref: "a".repeat(40) }, "", "inProgress"),
    presentation,
    store,
  );

  assert.match(runningHtml, /data-thread-git-arc-intersection-card="wait"/u);
  assert.match(runningHtml, /blocking%20thread/u);

  const completedHtml = renderSpecialized(makeItem("git_arc_wait", { ref: "a".repeat(40) }, [
    "Waited for claims and started Git arc",
    `Workbench arc receipt: ${JSON.stringify({
      action: "start",
      claimedPaths: ["src/feature"],
      intentName: "wait plan",
      ref: "c".repeat(40),
      version: 1,
    })}`,
  ].join("\n")));

  assert.match(completedHtml, /data-thread-git-arc-card="start"/u);
  assert.match(completedHtml, /data-thread-step-duration="waited"/u);
});

test("failed Git arc starts compose drift evidence into one named failure card", () => {
  const planRef = "a".repeat(40);
  const blockerRef = "b".repeat(40);
  const affectingCommit = "c".repeat(40);
  const driftedPath = "src/drifted.ts";
  const owner = threadEntry("thread-one", null, {
    checkpointCommit: planRef,
    intentDescription: "",
    intentName: "improve arc start card UX",
    scopePaths: [driftedPath],
    updatedAt: "2026-09-15T00:00:00.000Z",
  });
  const blocker = threadEntry("blocking-thread", {
    checkpointCommit: blockerRef,
    claimedPaths: [driftedPath],
    intentDescription: "",
    intentName: "blocking work",
    phase: "active",
    proposals: [],
    updatedAt: "2026-09-15T00:00:00.000Z",
  });
  const snapshot = {
    entries: [owner, blocker],
    error: null,
    freshness: "fresh" as const,
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    revision: 1,
  };
  const store = {
    getProjectSnapshot: (projectId: string) => projectId === "project" ? snapshot : null,
    getSnapshot: () => null,
    subscribe: () => () => undefined,
  } satisfies WorkbenchThreadSidebarStore;
  const presentation = {
    gitArcPlan: owner.gitArcPlan,
    harness: "codex" as const,
    onOpenThread: () => undefined,
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  };
  const failure: GitArcFailure = {
    action: "arcStart",
    code: "planDrift",
    commits: [{ commit: affectingCommit, paths: [driftedPath], subject: "affect the plan" }],
    comparison: [{ additions: 15, binary: false, deletions: 1, kind: "update", path: driftedPath }],
    conflicts: [{
      overlaps: [{ claimedPath: driftedPath, requestedPath: driftedPath }],
      owner: {
        checkpointCommit: blockerRef,
        intentName: "blocking work",
        lifecycle: "active",
        threadId: "blocking-thread",
        title: "blocking-thread",
      },
    }],
    dirtyPaths: [],
    headMovement: "fastForward",
    planRef,
    snapshotPaths: [driftedPath],
    version: 1,
  };
  const html = renderSpecialized(
    makeItem("git_arc_start", {}, formatGitArcFailureReceipt(failure), "failed"),
    presentation,
    store,
  );
  const closedHtml = renderSpecialized(
    makeItem("git_arc_start", {}, formatGitArcFailureReceipt(failure), "failed"),
    presentation,
    store,
    false,
  );

  // Closed, a failed start is one line: what failed and how much drifted; the evidence waits inside.
  assert.match(closedHtml, /Failed to start.*improve arc start card UX.*\+15.*-1/u);
  assert.doesNotMatch(closedHtml, /drifted\.ts|data-thread-git-arc-failure/u);
  assert.match(html, /Failed to start.*improve arc start card UX/u);
  assert.match(html, /Failed to claim drifted file.*drifted\.ts.*\+15.*-1/u);
  assert.doesNotMatch(html, />Edited</u);
  assert.match(html, /data-thread-git-arc-failure-intersections="inside-panel"/u);
  assert.match(html, /blocking-thread/u);
  assert.match(html, /affect the plan/u);

  const historicalHtml = renderSpecialized(
    makeItem("git_arc_start", {}, formatGitArcFailureReceipt(failure), "failed"),
    {
      ...presentation,
      gitArcPlan: { ...owner.gitArcPlan!, checkpointCommit: "d".repeat(40), intentName: "newer unrelated plan" },
    },
    store,
  );
  assert.doesNotMatch(historicalHtml, /newer unrelated plan/u);

  const ownerLocation = {
    daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(crypto.randomUUID()),
    projectId: snapshot.projectId,
  };
  const sourceOnlyStore = {
    ...store,
    getProjectSnapshot: () => null,
    getLocationSnapshot: (location: typeof ownerLocation) =>
      location.daemonId === ownerLocation.daemonId ? snapshot : null,
  };
  const sourceHtml = renderSpecialized(
    makeItem("git_arc_start", {}, formatGitArcFailureReceipt(failure), "failed"),
    { ...presentation, threadId: "thread-one" },
    sourceOnlyStore,
    true,
    ownerLocation,
  );
  assert.match(sourceHtml, /data-thread-reference-list="true"/u);
  assert.match(sourceHtml, /data-workbench-sidebar-thread-link="true"/u);
  const homeHtml = renderSpecialized(
    makeItem("git_arc_start", {}, formatGitArcFailureReceipt(failure), "failed"),
    { ...presentation, projectId: "", threadId: "thread-one" },
    sourceOnlyStore,
    true,
    ownerLocation,
  );
  assert.match(homeHtml, /data-workbench-sidebar-thread-link="true"/u);
});

test("title and subagent MCP operations use their dedicated renderers", () => {
  const titleHtml = renderSpecialized(makeItem(
    "task_set",
    { title: "Render wb MCP" },
    "Render wb MCP",
    "completed",
    "wb",
  ));
  const subagentHtml = renderSpecialized(makeItem("subagent_create", {
    message: "inspect renderer ownership",
    name: "Lumi",
    profileId: "profile-one",
    title: "Inspect renderers",
  }, "child-thread"));

  assert.match(titleHtml, /data-role="thread-title-command"/u);
  assert.match(titleHtml, /Render wb MCP/u);
  assert.match(subagentHtml, /Lumi/u);
});

test("global MCP messages use the agent message renderer", () => {
  const threadHtml = renderSpecialized(makeItem("message", {
    message: "review feedback",
    threadId: "review-target",
  }, ""));

  assert.match(threadHtml, /review-target/u);
});