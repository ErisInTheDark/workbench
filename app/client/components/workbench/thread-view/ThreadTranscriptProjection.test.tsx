/*
 * No production exports. Tests protect canonical SQLite order, grouping, hidden controls, turn ownership, and Browse attachment.
 */
import assert from "node:assert/strict";
import { createElement, createRef } from "react";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { mergeThreadItem, normalizeThreadItems } from "workbench-shared/workbench/thread/thread-item-normalization";
import { createWorkbenchAgentMessageOutput } from "workbench-shared/workbench/thread/thread-agent-message";
import { createWorkbenchActivatedSkillsInput } from "workbench-shared/workbench/thread/thread-activated-skills";
import { DaemonIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchToolOutput } from "workbench-shared/workbench/thread/thread-tool-output";
import type { WorkbenchBrowseResultEntry } from "workbench-shared/types";
import { planCanonicalTranscriptDisplay } from "workbench-shared/workbench/transcript/thread-transcript-display-planner";
import type {
  WorkbenchProjectedTranscriptItem,
  WorkbenchProjectedTranscriptTurn,
  WorkbenchTranscriptProjection,
} from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import type { ThreadReasoningStepReference } from "./thread-reasoning-display";
import ThreadExpandedContext from "./ThreadExpandedContext";
import ThreadTranscriptProjection from "./ThreadTranscriptProjection";
import ContextualProjectProvider from "../ContextualProjectProvider";
import { ThreadTestOpenActivityRuns } from "./thread-view-test-render";
import ThreadTranscriptImage from "./ThreadTranscriptImage";
import { WorkbenchDaemonAssetOriginContext, getWorkbenchTranscriptAssetUrl } from "../WorkbenchWorkspaceContext";

const assetDaemonId = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000123");

function turn(id: string, turnIndex: number, items: ThreadItem[]): WorkbenchProjectedTranscriptTurn {
  return {
    completedAt: 3,
    durationMs: 2_000,
    error: null,
    id,
    items,
    itemsView: "full",
    itemTimeline: [],
    startedAt: 1,
    status: "completed",
    turnIndex,
  };
}

function command(id: string, value: string): Extract<ThreadItem, { type: "commandExecution" }> {
  return {
    aggregatedOutput: "",
    command: value,
    commandActions: [],
    cwd: "C:/project",
    durationMs: 10,
    exitCode: 0,
    id,
    pluginId: null,
    processId: null,
    scriptPath: null,
    source: "agent",
    status: "completed",
    type: "commandExecution",
  };
}

function renderItems(
  items: ThreadItem[],
  hiddenReasoningStep: ThreadReasoningStepReference | null = null,
  durableItemCount = items.length,
  { expanded = false, status = "completed", liveTurnId = null, openActivityRunIds = [] }: {
    expanded?: boolean;
    status?: WorkbenchProjectedTranscriptTurn["status"];
    liveTurnId?: string | null;
    openActivityRunIds?: readonly string[];
  } = {},
) {
  const turns = [{ ...turn("turn", 0, items), status }];
  const projection: WorkbenchTranscriptProjection = {
    browseResultEntries: [], questionnaireEntries: [], steerEntries: [], approvalEntries: [],
    display: planCanonicalTranscriptDisplay({
      items: items.slice(0, durableItemCount).map((payload, itemIndex) => ({
        itemId: payload.id,
        itemIndex,
        payload,
        turnId: "turn",
      })),
      turns: [{ turnId: "turn", turnIndex: 0 }],
      virtualTail: items.slice(durableItemCount).map((payload) => ({
        payload,
        turnId: "turn",
      })),
    }),
    hasPreviousTurns: false,
    thread: {
      activityAt: 3_000,
      createdAt: 1_000,
      id: "thread",
      projectId: "project",
      cwd: "C:/project",
      projectRoot: "C:/project",
      title: "Thread",
      updatedAt: 3_000,
    },
    turnHistory: [],
    turns,
  };
  return renderToStaticMarkup(
    <WorkbenchDaemonAssetOriginContext.Provider value={{ kind: "source", daemonId: assetDaemonId }}>
    <ThreadTestOpenActivityRuns runIds={openActivityRunIds}>
    <ThreadExpandedContext value={expanded}>
    <ContextualProjectProvider filePaths={[]} id="project" rootPath="C:/project" skills={[]} workspaceRoots={[]}>
    <ThreadTranscriptProjection
      canLoadPreviousTurn={false}
      hiddenReasoningStep={hiddenReasoningStep}
      historySentinelRef={createRef<HTMLDivElement>()}
      presentationSource={{ kind: "sqlite", sourceKey: "codex:thread" }}
      projection={projection}
      liveTurnId={liveTurnId}
      relatedThreadsById={{}}
      subagents={[]}
    />
    </ContextualProjectProvider>
    </ThreadExpandedContext>
    </ThreadTestOpenActivityRuns>
    </WorkbenchDaemonAssetOriginContext.Provider>,
    // Jump names list every item, drawn or not, and display nothing.
  ).replaceAll(/ data-thread-jump-items="[^"]*"/g, "");
}

test("standalone skill and empty transport add no display while visible content survives", () => {
  const activated = createWorkbenchActivatedSkillsInput('<skill filename="example">Follow the workflow.</skill>');
  const message = (id: string, content: Extract<ThreadItem, { type: "userMessage" }>["content"]): ThreadItem => ({
    clientId: null, content, id, type: "userMessage",
  });
  const visibleParts: Extract<ThreadItem, { type: "userMessage" }>["content"][] = [
    [{ type: "text", text: "approved, keep going", text_elements: [] }],
    [{ type: "image", url: "/attachment.png" }],
    [{ type: "text", text: `${activated.text} is quoted user content`, text_elements: [] }],
  ];
  for (const durable of [false, true]) {
    const render = (items: ThreadItem[]) => renderItems(items, null, durable ? items.length : 0);
    for (const parts of visibleParts) {
      const visible = message("visible", parts);
      assert.equal(
        render([visible, message("skills", [activated, activated])]),
        render([visible]),
        "standalone hidden transport must not add a bubble",
      );
      assert.equal(
        render([message("visible", [...parts, activated])]),
        render([visible]),
        "mixed input must preserve visible content",
      );
    }
    const empty = message("empty", []);
    const visible = message("visible", visibleParts[0]);
    assert.equal(render([visible, empty]), render([visible]), "empty provider input must not add display");
  }
});

test("canonical projection keeps a proposal in place as its collapsed git arc card", () => {
  const proposal = {
    ...command("proposal", 'wb git arc propose --title "Keep this proposal" -- src/one.ts'),
    aggregatedOutput: "Workbench arc proposal: proposal-one\n",
  };
  const html = renderItems([proposal], null, 1);
  assert.match(html, /data-thread-git-arc-card="propose"/u);
  assert.match(html, /Keep this proposal/u);
  assert.doesNotMatch(html, /data-thread-checkpoint-card=/u);
});

test("expired command results bypass specialised cards and retain the command envelope", () => {
  const expired = {
    ...command("expired", 'wb git arc propose --title "Expired body" -- src/one.ts'),
    resultExpiredAt: 1_000,
  };
  const html = renderItems([expired]);

  assert.match(html, /Result expired\./u);
  assert.match(html, /wb git arc propose/u);
  assert.doesNotMatch(html, /data-thread-git-arc-card=/u);
});

test("native incoming messages and screenshots render once per identity after provider echo reconciliation", async () => {
  const assetUrl = "/api/transcript-assets/codex/thread/screenshot.png";
  const expectedUrl = getWorkbenchTranscriptAssetUrl(assetUrl, `/api/workspace/assets/${assetDaemonId}`);
  assert.ok(expectedUrl);
  const message = { message: "check cancellation cleanup", senderName: "iris", senderThreadId: "child" };
  const incoming: ThreadItem = { ...createWorkbenchAgentMessageOutput(message), id: "incoming", type: "functionCallOutput" };
  const screenshot: WorkbenchToolOutput = {
    id: "screenshot", type: "functionCallOutput", name: "screenshot", namespace: "workbench",
    output: [{ type: "input_text", text: "capture context" }, { type: "input_image", image_url: assetUrl, detail: "auto" }],
    workbenchInjectionAcceptedAt: 10,
  };
  const { workbenchInjectionAcceptedAt: _acceptedAt, ...echo } = screenshot;
  const recovery: ThreadItem = {
    id: "recovery", type: "functionCallOutput", name: "patch_recovery", namespace: "workbench", output: "patch recovery details",
  };
  const items = normalizeThreadItems([incoming, screenshot, incoming, echo, recovery], {
    mergeDuplicateItems: (stored, next) => mergeThreadItem(next, stored),
  });
  for (const durableCount of [0, items.length]) {
    const html = renderItems(items, null, durableCount);
    assert.equal(html.split(message.message).length - 1, 1);
    const sources = [...html.matchAll(/<img\b[^>]*src="([^"]+)"/gu)].map(match => match[1]);
    assert.deepEqual(sources, [expectedUrl]);
    assert.equal(html.includes(recovery.output as string), false);
  }
});

test("transcript assets use the selected app source and never fall back to another source", () => {
  const src = "/api/transcript-assets/codex/thread/screenshot.png";
  const attached = renderToStaticMarkup(createElement(
    WorkbenchDaemonAssetOriginContext.Provider,
    { value: { kind: "source", daemonId: assetDaemonId } },
    createElement(ThreadTranscriptImage, { alt: "screenshot", src }),
  ));
  assert.ok(attached.includes(`/api/workspace/assets/${assetDaemonId}/daemon/transcript-assets/`));
  const unavailablePeer = renderToStaticMarkup(createElement(
    WorkbenchDaemonAssetOriginContext.Provider,
    { value: { kind: "unavailable" } },
    createElement(ThreadTranscriptImage, { alt: "screenshot", src }),
  ));
  assert.doesNotMatch(unavailablePeer, /<img\b/u);
});

test("SQLite projection preserves canonical order with initially closed Browse details", () => {
  const first: ThreadItem = {
    id: "first",
    memoryCitation: null,
    delivery: null,
    questions: null,
    phase: "commentary",
    text: "First SQLite item",
    type: "agentMessage",
  };
  const browse: Extract<ThreadItem, { type: "commandExecution" }> = {
    aggregatedOutput: "",
    command: 'wb browse run --thread thread --session rendering --summary "Check page" --command "snapshot --compact"',
    commandActions: [],
    cwd: "C:/project",
    durationMs: 10,
    exitCode: 0,
    id: "browse",
    pluginId: null,
    processId: null,
    scriptPath: null,
    source: "agent",
    status: "completed",
    type: "commandExecution",
  };
  const last: ThreadItem = {
    id: "last",
    memoryCitation: null,
    phase: "final_answer",
    delivery: null,
    questions: null,
    text: "Last SQLite item",
    type: "agentMessage",
  };
  const turns = [
    turn("turn-one", 0, [first, last]),
    turn("turn-two", 1, [browse]),
  ];
  const browseResultEntries: WorkbenchBrowseResultEntry[] = [{
    action: "snapshot",
    actionIndex: 0,
    assetUrl: null,
    commandItemId: browse.id,
    detailKind: "result",
    detailLabel: "SQLite Browse detail",
    detailText: "Attached to turn two",
    durationMs: 10,
    entryKey: "browse:0",
    recordedAt: 2_000,
    session: "rendering",
    state: "completed",
    threadId: "thread",
    turnId: "turn-two",
  }];
  const projection: WorkbenchTranscriptProjection = {
    browseResultEntries, questionnaireEntries: [], steerEntries: [], approvalEntries: [],
    display: planCanonicalTranscriptDisplay<WorkbenchProjectedTranscriptItem>({
      items: [
        { itemId: first.id, itemIndex: 0, payload: first, turnId: "turn-one" },
        { itemId: last.id, itemIndex: 1, payload: last, turnId: "turn-one" },
        { itemId: browse.id, itemIndex: 2, payload: browse, turnId: "turn-two" },
      ],
      turns: turns.map(({ id, turnIndex }) => ({ turnId: id, turnIndex })),
    }),
    hasPreviousTurns: false,
    thread: {
      activityAt: 3_000,
      createdAt: 1_000,
      id: "thread",
      projectId: "project",
      cwd: "C:/project",
      projectRoot: "C:/project",
      title: "Thread",
      updatedAt: 3_000,
    },
    turnHistory: [],
    turns,
  };

  const html = renderToStaticMarkup(
    <ThreadTestOpenActivityRuns runIds={[browse.id]}>
    <ThreadTranscriptProjection
      canLoadPreviousTurn={false}
      historySentinelRef={createRef<HTMLDivElement>()}
      presentationSource={{ kind: "sqlite", sourceKey: "codex:thread" }}
      projection={projection}
      liveTurnId={null}
      relatedThreadsById={{}}
      subagents={[]}
    />
    </ThreadTestOpenActivityRuns>,
  );

  const firstIndex = html.indexOf("First SQLite item");
  const lastIndex = html.indexOf("Last SQLite item");
  // The recorded snapshot step renders in turn two; its answer opens beneath the row.
  const browseIndex = html.indexOf(">Snapshot<");
  assert.notEqual(firstIndex, -1);
  assert.notEqual(browseIndex, -1);
  assert.notEqual(lastIndex, -1);
  assert.equal(firstIndex < lastIndex && lastIndex < browseIndex, true);
  assert.equal((html.match(/data-thread-history-turn-id="turn-one"/gu) ?? []).length, 1);
  assert.equal((html.match(/data-thread-history-turn-id="turn-two"/gu) ?? []).length, 1);
});

test("SQLite normal projection keeps command runs and reasoning closed until opened", () => {
  const commandHtml = renderItems([
    command("one", "alpha --one"),
    command("two", "beta --two"),
  ], null, 1);
  const commandText = commandHtml.replace(/<[^>]+>/gu, "");
  assert.match(commandText, /2exec/u);
  assert.match(commandHtml, /aria-expanded="false"/u);
  assert.doesNotMatch(commandText, /alpha --one/u);

  const openRun = { openActivityRunIds: ["reasoning"] };
  const detailedHtml = renderItems([{
    content: [],
    id: "reasoning",
    summary: ["Careful title\nUseful description."],
    type: "reasoning",
  }], null, 1, { ...openRun, expanded: true });
  assert.equal(
    (detailedHtml.match(/Careful title/gu) ?? []).length,
    2,
    "opened reasoning keeps the complete title in both its preview and full display",
  );
  assert.match(detailedHtml, /Useful description\./u);
  assert.match(detailedHtml, /<details[^>]*\bopen=/u);
  assert.match(detailedHtml, /<details/u);

  const staticHtml = renderItems([{
    content: [],
    id: "reasoning",
    summary: ["Static title"],
    type: "reasoning",
  }], null, 1, openRun);
  assert.match(staticHtml, /Reasoned:\s*<\/span><span[^>]*>Static title/u);
  assert.doesNotMatch(staticHtml, /<details/u);
});

test("only the thread's live turn renders live; a provider's leftover inProgress turn renders settled", () => {
  // A status-less compaction (older daemons) is active exactly while its turn is live.
  const compaction = { id: "compaction", type: "contextCompaction" } as ThreadItem;
  const orphaned = renderItems([compaction], null, 1, { status: "inProgress", liveTurnId: null });
  assert.doesNotMatch(orphaned, /Compacting context/u, "an idle thread's leftover inProgress turn renders settled");
  const live = renderItems([compaction], null, 1, { status: "completed", liveTurnId: "turn" });
  assert.match(live, /Compacting context/u, "the working thread's turn renders live whatever its provider status");
});

test("SQLite normal projection removes only the newest live reasoning section", () => {
  const html = renderItems([{
    content: [],
    id: "reasoning",
    summary: ["Earlier title\nEarlier detail.", "Latest title\nLatest detail."],
    type: "reasoning",
  }], {
    itemId: "reasoning",
    sectionIndex: 1,
    source: "summary",
  }, 1, { openActivityRunIds: ["reasoning"] });

  assert.match(html, /Earlier title/u);
  assert.doesNotMatch(html, /Latest title|Latest detail/u);
});
