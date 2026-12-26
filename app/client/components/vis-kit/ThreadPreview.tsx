/*
 * Exports:
 * - default ThreadPreview: a real Workbench transcript inside a vis page, from render-lab shorthand items; MCP calls are
 *   presented by the given skill matcher functions and draw the given skill components, as the app would, with optional
 *   transcript context (subagents, related threads), live or finished, optionally timed; items added later enter as they would live. The agent's
 *   headless checks see every run, step and card open. A header, such as the real shell header, sticks over it and a footer,
 *   such as the real composer, sits under it, in one scroller as in a thread view.
 */
"use client";

import {
  createElement, useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps, type ElementType, type ReactNode,
} from "react";
import type { JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import ThreadTextPresentationController from "../../workbench/thread/ThreadTextPresentationController";
import ThreadTextPresentationContext from "../workbench/ThreadTextPresentationContext";
import { createThreadRenderFixture, type ThreadRenderFixtureTimes } from "../workbench/thread-view/thread-render-lab-input";
import { ThreadComponentFrame } from "../workbench/thread-view/ThreadComponentTree";
import ThreadItemActionsContext, { readOnlyThreadItemActions } from "../workbench/thread-view/ThreadItemActionsContext";
import ThreadRenderLabBoundary from "../workbench/thread-view/ThreadRenderLabBoundary";
import ThreadRenderSurface from "../workbench/thread-view/ThreadRenderSurface";
import { withThreadRenderStatus, type ThreadRenderContext } from "../workbench/thread-view/thread-render-lab-options";
import { ThreadSkillComponentPreviewContext, type ThreadSkillComponentPreview } from "../workbench/thread-view/ThreadSkillCallComponent";
import StaticSkillMcpMatchers, { type SkillMcpMatcherFunction } from "./StaticSkillMcpMatchers";
import { tooltip } from "../ui/tooltip-attributes";
import { isAgentCheck } from "./vis-bridge";

const PRESENTATION_SOURCE = { kind: "json" as const, sourceKey: "vis-preview" };

function Problem({ children }: { children: string }) {
  return <p className="m-0 whitespace-pre-wrap text-[0.78rem] text-danger" role="alert">{children}</p>;
}

/** A number that changes with the items, so the boundary clears an earlier error. */
function revisionOf(text: string) {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0;
  return hash;
}

export default function ThreadPreview({
  agentExpanded = true, className, components = {}, context, footer, header, items, live = false, matchers = [], open = false, times,
  viewport,
}: {
  /** The transcript scroller's element and gestures, for the real shell header's auto-hide. */
  viewport?: ComponentProps<typeof ThreadRenderSurface>["viewport"];
  /** Real shell chrome sticking over the transcript, such as `WorkbenchShellHeader`. */
  header?: ReactNode;
  /** When the turn started and ended, in epoch seconds, so its message and turn-end timestamps draw. */
  times?: ThreadRenderFixtureTimes;
  /** Sizes the scroll viewport, such as a fixed height so a footer composer can stick. */
  className?: string;
  /** Real thread chrome under the transcript, such as a sticky `ThreadComposer`. */
  footer?: ReactNode;
  /** Off: the agent's checks see the transcript as the user does, closed cards and all. */
  agentExpanded?: boolean;
  /** Activity cards start open for everyone, steps inside them as the app starts them. */
  open?: boolean;
  /** The turn is still working, so running steps stay running and activity cards show their status. */
  live?: boolean;
  /** A skill's components by name, as its matcher's `component` names them; each gets `{ ...props, call }`, or `batch` for events. */
  components?: Readonly<Record<string, ElementType>>;
  /** Transcript surroundings, such as the thread's subagents and related threads, so their names and colours resolve. */
  context?: ThreadRenderContext;
  /**
   * One turn: command strings, `{ command }`, or `{ type }` userMessage/agentMessage/reasoning/webSearch/mcpToolCall/events
   * (`{ type: "events", server, event, title?, arguments?, deliveryDetails?, events: [payload | { id, at, data }] }`).
   */
  items: readonly JsonValue[];
  /** A skill's matcher files' default exports, first answer wins. */
  matchers?: readonly SkillMcpMatcherFunction[];
}) {
  const [text] = useState(() => new ThreadTextPresentationController());
  useEffect(() => () => text.dispose(), [text]);
  // Matchers come from imports, so their identities only change when the page's code does.
  const skillMcpMatchers = useMemo(() => new StaticSkillMcpMatchers(matchers), matchers); // eslint-disable-line react-hooks/exhaustive-deps
  const failures = useSyncExternalStore(skillMcpMatchers.subscribe, () => skillMcpMatchers.failures, () => skillMcpMatchers.failures);
  const itemsKey = JSON.stringify(items);
  const fixture = useMemo(() => {
    try { return { thread: withThreadRenderStatus(createThreadRenderFixture([...items], times), live ? "inProgress" : "preserve"), error: null }; }
    catch (error) { return { thread: null, error: error instanceof Error ? error.message : String(error) }; }
  }, [itemsKey, live, times?.startedAt, times?.completedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const preview = useMemo<ThreadSkillComponentPreview>(() => ({ component, fallback, inline, props }) => {
    const Component = components[component];
    if (!Component) {
      return inline
        ? <span className="text-danger" {...tooltip(`${component} isn't in ThreadPreview's components.`)}>{fallback}</span>
        : <><Problem>{`${component} isn't in ThreadPreview's components.`}</Problem>{fallback}</>;
    }
    return <ThreadComponentFrame inline={inline ?? false}>{createElement(Component, props)}</ThreadComponentFrame>;
  }, [components]);
  return (
    <ThreadTextPresentationContext value={text}>
      <ThreadItemActionsContext.Provider value={readOnlyThreadItemActions}>
        <ThreadSkillComponentPreviewContext value={preview}>
          {fixture.error ? <Problem>{fixture.error}</Problem> : null}
          {failures.map(failure => <Problem key={failure}>{failure}</Problem>)}
          {/* A revision, not a key: new items reach the same transcript, so they enter as they would live. */}
          <ThreadRenderLabBoundary revision={revisionOf(itemsKey)}>
            <ThreadRenderSurface
              className={className}
              context={context}
              footer={footer}
              header={header}
              viewport={viewport}
              // The agent's headless checks cannot click rows open, so they see every body; the user's card stays as the app.
              expanded={open ? "runs" : agentExpanded && isAgentCheck()}
              presentationSource={PRESENTATION_SOURCE}
              skillMcpMatchers={skillMcpMatchers}
              thread={fixture.thread}
            />
          </ThreadRenderLabBoundary>
        </ThreadSkillComponentPreviewContext>
      </ThreadItemActionsContext.Provider>
    </ThreadTextPresentationContext>
  );
}
