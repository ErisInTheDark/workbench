/*
 * Exports:
 * - default ThreadProfileChange: one profile becoming another in the transcript, each side by its provider icon and the
 *   label the composer shows for it.
 */
"use client";

import type { ThreadProfileSnapshot } from "workbench-shared/workbench/thread/workbench-thread-items";
import { ModelProviderIcon } from "../opencode-providers";
import { ArrowRightIcon } from "../workbench-icons";
import ComposerProfileLabel from "./ComposerProfileLabel";
import { getComposerProfileDisplayParts } from "./composer-profile-label";

function ProfileSide ({ muted = false, snapshot }: { muted?: boolean; snapshot: ThreadProfileSnapshot }) {
  return (
    <span className={`inline-flex items-center gap-1 leading-none ${muted ? "opacity-60" : "font-semibold"}`}>
      <ModelProviderIcon className="shrink-0" harness={snapshot.harness} modelId={snapshot.model} size={14} />
      <ComposerProfileLabel label={getComposerProfileDisplayParts(snapshot, snapshot.agentLabel, snapshot.modelLabel)} />
    </span>
  );
}

export default function ThreadProfileChange ({ from, to }: { from: ThreadProfileSnapshot; to: ThreadProfileSnapshot }) {
  return (
    <span className="inline-flex flex-wrap items-center justify-center gap-1.5 not-italic">
      <ProfileSide muted snapshot={from} />
      <ArrowRightIcon aria-hidden className="shrink-0 opacity-30" size={16} />
      <ProfileSide snapshot={to} />
    </span>
  );
}
