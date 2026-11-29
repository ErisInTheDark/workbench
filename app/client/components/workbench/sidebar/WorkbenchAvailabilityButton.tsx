/*
 * Exports:
 * - default WorkbenchAvailabilityButton: sidebar header toggle between available and away for the whole app; while away, agents'
 *   new questionnaires and approvals fail unless they confirm waiting for the user.
 */
"use client";

import { useRef, useState } from "react";
import useWorkspaceObservation from "../../../workbench/app/use-workspace-observation";
import IconButton from "../../ui/IconButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { useWorkbenchWorkspace } from "../WorkbenchWorkspaceContext";
import { CircleIcon, MoonIcon } from "../workbench-icons";

export default function WorkbenchAvailabilityButton() {
  const workspace = useWorkbenchWorkspace();
  const observed = useWorkspaceObservation(workspace, { kind: "userAvailability" });
  const [pending, setPending] = useState<{ id: number; away: boolean } | null>(null);
  const nextRequest = useRef(0);
  const fact = observed.value?.data ?? null;
  const away = pending?.away ?? fact?.away ?? false;
  const toggle = () => {
    const request = { id: ++nextRequest.current, away: !away };
    setPending(request);
    void workspace.rpc.requestRaw({ method: "app/availability/set", params: { away: request.away } })
      .catch((error: unknown) => { console.error("Workbench availability change failed.", error); })
      .finally(() => { setPending(current => current?.id === request.id ? null : current); });
  };
  const hint = !fact ? `Availability unavailable${observed.failure ? `: ${observed.failure}` : ""}`
    : away ? "Away: agents work without asking you. Click when you are back."
      : "Available: agents may ask you questions. Click to go away.";
  const Icon = away ? MoonIcon : CircleIcon;
  return <span className="inline-flex" {...tooltip(hint)}>
    <IconButton label="Away" tooltip={null} display="hover-border" type="button" aria-pressed={away} disabled={!fact}
      onClick={toggle}>
      <Icon size={20} />
    </IconButton>
  </span>;
}
