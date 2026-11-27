/*
 * Exports:
 * - default WorkbenchAvailabilityButton: sidebar header toggle between available and away; while away, agents' new questionnaires and
 *   approvals fail unless they confirm waiting for the user.
 */
"use client";

import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import IconButton from "../../ui/IconButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { useWorkbenchClientState, useWorkbenchGlobalPreference } from "../workbench-client-state-context";
import { CircleIcon, MoonIcon } from "../workbench-icons";

export default function WorkbenchAvailabilityButton() {
  const release = appStateReleases.userAway.version;
  const [away, setAway] = useWorkbenchGlobalPreference("userAway", false, release);
  // Unpersisted toggles never reach daemons, so the control waits for the app database instead of pretending.
  const persistable = useWorkbenchClientState(state => state.schemaVersion >= release);
  const hint = !persistable ? "App database reload needed"
    : away ? "Away: agents work without asking you. Click when you are back."
      : "Available: agents may ask you questions. Click to go away.";
  const Icon = away ? MoonIcon : CircleIcon;
  return <span className="inline-flex" {...tooltip(hint)}>
    <IconButton label="Away" tooltip={null} display="hover-border" type="button" aria-pressed={away} disabled={!persistable}
      onClick={() => setAway(!away)}>
      <Icon size={20} />
    </IconButton>
  </span>;
}
