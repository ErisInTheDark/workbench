/*
 * Exports:
 * - default ReloadActionTip: reload tooltip listing the scopes reloaded and any restarts or migrations.
 * - ReloadImpactDetails: restarts and migrations as readable lines, or inline on one wrapping row.
 * - ReloadScopesTip: reload tooltip listing the scopes and any restart or migration.
 * - UpdateImpactTip: update tooltip saying how many updates pull, the version it lands on when it changes, then which
 *   scopes reload and what restarts or migrates.
 */
"use client";

import { DatabaseArrowUpIcon, ResetIcon } from "../workbench-icons";
import { formatDeviceVersion, type ReloadDevicePlan, type ReloadImpact } from "./reload-device";

export function ReloadImpactDetails({ impact, inline = false }: { impact: ReloadImpact; inline?: boolean }) {
  if (!impact.restarts.length && !impact.migrates) return null;
  return (
    <span className={inline
      ? "inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.72rem] leading-4"
      : "flex flex-col gap-0.5"}>
      {impact.restarts.length ? (
        <span className="inline-flex items-center gap-1 text-danger">
          <ResetIcon size={12} />
          <span>Restarts {impact.restarts.join(", ")}</span>
        </span>
      ) : null}
      {impact.migrates ? (
        <span className="inline-flex items-center gap-1 text-fg/muted">
          <DatabaseArrowUpIcon size={12} />
          <span>Migrates a database</span>
        </span>
      ) : null}
    </span>
  );
}

export function ReloadScopesTip({ scopes, impact, selection = false }: {
  scopes: readonly string[];
  impact: ReloadImpact;
  selection?: boolean;
}) {
  return (
    <span className="flex max-w-64 flex-col gap-1">
      <span>{selection ? "Reload selected scopes" : "Reload these scopes"}</span>
      <span className="break-words font-mono text-[0.72rem] leading-4 text-fg/muted">{scopes.join(", ")}</span>
      <ReloadImpactDetails impact={impact} />
    </span>
  );
}

export function UpdateImpactTip({ plan, version = null }: {
  plan: NonNullable<ReloadDevicePlan["update"]>;
  version?: number | null;
}) {
  const targetVersion = version !== null ? version + plan.count : null;
  return (
    <span className="flex max-w-64 flex-col gap-1">
      <span>
        Pull {plan.count} {plan.count === 1 ? "update" : "updates"}, then reload everything.
        {plan.impact ? "" : " What it reloads is not known yet."}
      </span>
      {version !== null && targetVersion !== null && targetVersion !== version ? (
        <span className="text-fg/muted">
          Version <span className="font-mono">{formatDeviceVersion(version)}</span> →{" "}
          <span className="font-mono">{formatDeviceVersion(targetVersion)}</span>
        </span>
      ) : null}
      {plan.impact ? (
        <>
          {plan.scopes?.length ? (
            <span className="break-words font-mono text-[0.72rem] leading-4 text-fg/muted">{plan.scopes.join(", ")}</span>
          ) : null}
          <ReloadImpactDetails impact={plan.impact} />
        </>
      ) : null}
    </span>
  );
}

export default function ReloadActionTip({ plan, selection }: {
  plan: NonNullable<ReloadDevicePlan["reload"]>;
  selection?: boolean;
}) {
  return <ReloadScopesTip scopes={plan.scopes} impact={plan} selection={selection} />;
}
