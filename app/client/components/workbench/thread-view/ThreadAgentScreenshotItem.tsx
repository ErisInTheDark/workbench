/*
 * Exports:
 * - default ThreadAgentScreenshotItem: shared captured-image surface without user-message authority.
 */
"use client";

import type { ReactNode } from "react";
import ThreadTranscriptImage from "./ThreadTranscriptImage";

export default function ThreadAgentScreenshotItem({
  images,
  timestamp,
}: {
  images: readonly string[];
  timestamp?: ReactNode;
}) {
  if (!images.length) return null;
  return (
    <section className="flex flex-col items-start py-3" data-thread-user-message-state="agent-screenshot-steer">
      <div className="w-full max-w-[42rem] space-y-2">
        {images.map((url, index) => (
          <ThreadTranscriptImage key={index} alt="Agent-captured screenshot" className="max-w-[28rem]" src={url} />
        ))}
      </div>
      {timestamp}
    </section>
  );
}
