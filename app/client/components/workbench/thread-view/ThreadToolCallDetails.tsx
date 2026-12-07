/*
 * Exports:
 * - default ThreadToolCallDetails: render a tool invocation, captured output and any media it read through the ordinary shell-command code surface. Keywords: tool call, input, output, disclosure.
 * - ThreadHydratedToolCallDetails: the same surface for a tool item whose output may hydrate on open, with loading and retry states.
 */
"use client";

import type { ReactNode } from "react";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import ThreadCodeDisplay, { ThreadCommandHeader } from "./ThreadCodeDisplay";
import ThreadDeferredBodyAlert from "./ThreadDeferredBodyAlert";
import { useTranscript } from "../use-transcript";

export default function ThreadToolCallDetails({
  invocation,
  media,
  output,
}: {
  invocation: string;
  media?: ReactNode;
  output?: string | null;
}) {
  return (
    <ThreadCodeDisplay
      header={<ThreadCommandHeader command={invocation} surface="framed" />}
      media={media}
      output={output?.trim() || undefined}
      preview
      variant="plain"
    />
  );
}

/** Mount only where the output shows (an opened disclosure): mounting is what loads a deferred body. */
export function ThreadHydratedToolCallDetails<Item extends ThreadItem>({
  invocation,
  item,
  media,
  output,
}: {
  invocation: string;
  item: Item;
  media?: ReactNode;
  output: (item: Item) => string | null;
}) {
  const body = useTranscript.item(item);
  return (
    <>
      <ThreadToolCallDetails
        invocation={invocation}
        media={media}
        output={body.status === "ready" ? output(body.item) : body.status === "loading" ? "Loading output…" : null}
      />
      <ThreadDeferredBodyAlert body={body} noun="Output" />
    </>
  );
}
