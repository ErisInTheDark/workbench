/*
 * Keywords: thread, subagent, nickname, role, hue.
 * Exports:
 * - default ThreadAgentName: render identity-coloured nicknames with distinct role labels.
 * - useLeadingAgentName: a thread's agent name when the agent names setting lets it lead titles.
 * - ThreadAgentNamedTitle: an agent's name leading its thread's muted title.
 */
"use client";

import type { ReactNode } from "react";
import { getThreadAgentAccentHue, getThreadAgentLabelParts, type ThreadAgentIdentitySubject } from "../../../workbench/thread/thread-subagents";
import type { IdentityAccentStyle } from "../../../workbench/identity-accent-color";
import { useSettings } from "../use-settings";

export default function ThreadAgentName ({
  accentChromaPercent,
  className = "",
  roleClassName = "text-fg/muted",
  subagent,
  thread,
}: {
  accentChromaPercent?: number;
  className?: string;
  roleClassName?: string;
  subagent?: ThreadAgentIdentitySubject | null;
  thread: {
    agentNickname?: string | null;
    agentRole?: string | null;
  } | null | undefined;
}): ReactNode {
  const label = getThreadAgentLabelParts(thread, subagent);
  if (!label.nickname) {
    return (
      <span className={className}>
        {label.text}
      </span>
    );
  }
  const hasDistinctRole = Boolean(
    label.role
    && label.nickname.localeCompare(label.role, undefined, { sensitivity: "accent" }) !== 0,
  );
  const accentStyle: IdentityAccentStyle | undefined = subagent ? {
    "--identity-hue": getThreadAgentAccentHue(subagent),
    "--hue-chroma": `${accentChromaPercent ?? 90}%`,
  } : undefined;

  return (
    <span className={className}>
      <span
        className={`font-medium ${subagent ? "text-hue-(--identity-hue)" : ""}`}
        style={accentStyle}
      >{label.nickname}</span>
      {hasDistinctRole ? <span className={roleClassName}> ({label.role})</span> : null}
    </span>
  );
}

/** The name when the user's setting lets agent names lead titles in rows, tabs and thread links. */
export function useLeadingAgentName(name: string | null | undefined) {
  return useSettings().get("agentNames") === "prominent" ? name ?? undefined : undefined;
}

export function ThreadAgentNamedTitle({ name, title }: { name: string; title: ReactNode }) {
  return (
    <>
      <span className="font-medium">{name}</span>
      {" "}
      <span className="text-fg/muted">{title}</span>
    </>
  );
}
