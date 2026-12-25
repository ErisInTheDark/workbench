/*
 * Exports:
 * - ReloadWords: a reload button's label, naming what it restarts and whether it migrates.
 * - updateMenu: this device's update and its pull-only alternate as a menu, each holding as long as its button would.
 * - default WorkbenchReloadDevice: one device as a disclosure: its name and checkout version, a joined Reload | update pill (or one plain
 *   "Update & reload" with impact chips for update-only devices), and its dirt tree when open; picked tree rows turn
 *   Reload into reloading just those. Its tree, status and actions animate as they change; an unreachable device says
 *   why in its actions' place.
 */
"use client";

import { useState } from "react";

import PrimaryButton from "../../ui/PrimaryButton";
import ContextMenuCapability from "../ContextMenuCapability";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import { ArrowDownIcon, BotIcon, ChevronDownIcon, DatabaseArrowUpIcon, ReloadIcon, ResetIcon } from "../workbench-icons";
import ReloadActionTip, { UpdateImpactTip } from "./ReloadActionTip";
import ReloadImpactChips from "./ReloadImpactChips";
import {
  formatDeviceVersion, planReloadSelection, restartSummary, type ReloadDevicePlan, type ReloadImpact, type ReloadSelectionPlan,
} from "./reload-device";
import { useReloadRequest, type ReloadDevicePorts, type ReloadDeviceState } from "./use-reload-devices";
import WorkbenchReloadTree from "./WorkbenchReloadTree";
import { swapMotionClassName, textSwapMotionClassName } from "../../../tailwind/enter-motion-classes";
import useSidebarMotion from "../sidebar/use-sidebar-motion";
import { tooltip } from "../../ui/tooltip-attributes";

const SIDEBAR_BUTTON = "!shrink-0 [&>span:first-of-type]:!inset-[3px]";

/** "Reload", or what it restarts, so the button is its own warning; a database glyph when a store migrates. */
export function ReloadWords({ reload }: { reload: ReloadImpact & { danger: boolean } }) {
  return (
    <span className="flex min-w-0 items-center whitespace-nowrap">
      {reload.danger ? <ResetIcon className="mr-1 shrink-0" size={14} /> : <ReloadIcon className="mr-1 shrink-0" size={14} />}
      <span className="truncate">{reload.danger ? `Restart ${restartSummary(reload.restarts)}` : "Reload"}</span>
      {reload.migrates ? <DatabaseArrowUpIcon className="ml-1 shrink-0" size={12} /> : null}
    </span>
  );
}

/**
 * This device's update with its Shift alternate (pulling without reloading), each holding as long as its button would. On
 * touch a tap on the update opens this, since the update holds to confirm.
 */
export function updateMenu({ update, reload, onUpdate }: {
  update: NonNullable<ReloadDevicePlan["update"]>;
  reload: ReloadDevicePlan["reload"];
  onUpdate: (reloadAfter: boolean) => void;
}): WorkbenchContextMenuDefinition {
  const danger = update.danger || Boolean(reload?.danger);
  return {
    id: "reload-update",
    label: "Update",
    items: [
      { id: "update", icon: <ArrowDownIcon size={16} />, label: "Update & reload", tone: danger ? "danger" : "default",
        holdToConfirmMs: danger ? Math.max(update.holdMs, reload?.holdMs ?? 0) : update.holdMs, onSelect: () => onUpdate(true) },
      { id: "pull", icon: <ArrowDownIcon size={16} />, label: `Pull ${update.count} without reloading`,
        holdToConfirmMs: update.holdMs, onSelect: () => onUpdate(false) },
    ],
  };
}

function DeviceActions({ local, plan, selection, disabled, running, ports, version, onResolve, onRequest }: {
  local: boolean;
  plan: ReloadDevicePlan;
  selection: ReloadSelectionPlan | null;
  disabled: boolean;
  running: string | null;
  ports: ReloadDevicePorts;
  version: number | null;
  onResolve: (() => void) | null;
  onRequest: (request: () => Promise<unknown>) => void;
}) {
  const shift = useNonTextInputShiftKey({ allowWhileTextInputFocused: true });
  if (running) {
    return <PrimaryButton className={`${SIDEBAR_BUTTON} ${swapMotionClassName}`} disabled key={running} pendingHalo shape="compact">
      {running}
    </PrimaryButton>;
  }
  const reload = selection ?? plan.reload;
  const update = plan.update && !plan.update.blocked && !plan.issue ? plan.update : null;
  // Shift pulls without reloading; only this device's app can sequence that.
  const pullOnly = local && shift;
  const reloadButton = reload ? (
    <PrimaryButton
      className={SIDEBAR_BUTTON}
      disabled={disabled}
      holdToConfirmMs={reload.holdMs}
      onClick={() => onRequest(selection ? () => ports.reloadScopes(selection.scopes) : ports.reloadAll)}
      segment={update ? "start" : undefined}
      shape="compact"
      {...tooltip(<ReloadActionTip plan={reload} selection={Boolean(selection)} />, { placement: "right" })}
      tone={reload.danger ? "danger" : "default"}
    >
      <ReloadWords reload={reload} />
    </PrimaryButton>
  ) : null;
  // Update & reload reloads everything, whatever is picked.
  const updateDanger = Boolean(update && !pullOnly && (update.danger || plan.reload?.danger));
  const updateButton = update ? (
    <ContextMenuCapability
      menu={local && !disabled ? updateMenu({ update, reload: plan.reload, onUpdate: reloadAfter => onRequest(() => ports.pull(reloadAfter)) }) : null}
      tapOpens
    >
      <PrimaryButton
        {...tooltip(<UpdateImpactTip plan={update} version={version} />, { placement: "right" })}
        className={SIDEBAR_BUTTON}
        disabled={disabled}
        holdToConfirmMs={updateDanger ? Math.max(update.holdMs, plan.reload?.holdMs ?? 0) : update.holdMs}
        onClick={() => onRequest(() => ports.pull(!pullOnly))}
        segment={reload ? "end" : undefined}
        shape="compact"
        tone={updateDanger ? "danger" : "default"}
      >
        <ArrowDownIcon size={14} />
        {pullOnly ? <span className="ml-1">Pull {update.count}</span>
          : reload ? <span className="ml-0.5">{update.count}</span> : <span className="ml-1">Update & reload</span>}
      </PrimaryButton>
    </ContextMenuCapability>
  ) : null;
  const quietUpdate = plan.update && (plan.update.blocked || plan.issue && !onResolve) ? (
    <span
      className="inline-flex items-center gap-0.5 pr-1 text-[0.74rem] text-fg/muted"
      {...tooltip(plan.update.blocked ?? "This update conflicts with local work; resolve it on that device.", { placement: "right" })}
    >
      <ArrowDownIcon size={12} />{plan.update.count}
    </span>
  ) : null;
  const resolveButton = plan.issue && onResolve ? (
    <PrimaryButton className={SIDEBAR_BUTTON} disabled={disabled} onClick={onResolve} shape="compact" tone="attention">
      <BotIcon className="mr-1" size={14} />{plan.issue === "failure" ? "Resolve issues" : "Resolve conflicts"}
    </PrimaryButton>
  ) : null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {quietUpdate}
      <span className="flex items-center">{reloadButton}{updateButton}</span>
      {resolveButton}
    </span>
  );
}

export default function WorkbenchReloadDevice({ device, motionKey, startOpen = false }: {
  device: ReloadDeviceState;
  /** The key the device list animates it by. */
  motionKey: string;
  startOpen?: boolean;
}) {
  const motion = useSidebarMotion();
  const { name, local, plan, pendingScopes, running, blockedBy, error, unavailable, ports, resolve: onResolve } = device;
  const versionLabel = device.version ? (
    <span
      {...tooltip(device.version.head, { placement: "top" })}
      className="shrink-0 whitespace-nowrap font-numeric text-[0.76rem] leading-5 text-fg/muted tabular-nums"
    >
      {formatDeviceVersion(device.version.number)}
    </span>
  ) : null;
  const [open, setOpen] = useState(startOpen);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const { request, requesting, error: requestError } = useReloadRequest();
  const pending = new Set(pendingScopes);
  const hasTree = plan.tree.length > 0;
  const expanded = open && hasTree;
  const selection = planReloadSelection(plan.tree, picked);
  const pick = (scope: string, next: boolean) => {
    // Picks that went clean must not revive if their scope dirties again.
    const updated = new Set(selection ? picked : []);
    if (next) updated.add(scope);
    else updated.delete(scope);
    setPicked(updated);
  };
  // The Reload button names its own impact; update-only devices preview what the update would do.
  const impact = plan.reload ? null : plan.update?.impact ?? null;
  const chips = impact && (impact.restarts.length || impact.migrates) ? <ReloadImpactChips impact={impact} /> : null;
  // Why nothing is offered sits where the actions would: unreachable; an up-to-date device shows only its version.
  const quiet = running ? null : unavailable;
  const blocked = blockedBy !== null || requesting;
  const offered = expanded && selection ? selection : plan.reload;
  const slotKey = quiet ? `quiet:${quiet}` : running ? "running" : [
    offered ? offered.danger ? "restart" : "reload" : "",
    plan.update ? plan.update.blocked || plan.issue && !onResolve ? "quiet-update" : plan.issue ? "" : "update" : "",
    plan.issue && onResolve ? "resolve" : "",
  ].join(".");
  const shownError = requestError || error;
  const actions = (
    <DeviceActions
      disabled={blocked}
      local={local}
      onRequest={request}
      onResolve={onResolve}
      plan={plan}
      ports={ports}
      running={running}
      selection={expanded ? selection : null}
      version={device.version?.number ?? null}
    />
  );
  return (
    <section ref={motion.container} className="relative border-b border-fg/8 py-1.5 last:border-b-0" {...motion.motionKey(motionKey)}>
      <div ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
      <div className="flex min-h-9 min-w-0 items-center gap-2" {...motion.motionKey("device:head")}>
        <div className="flex min-w-0 flex-1 items-start gap-1">
          <button
            aria-expanded={hasTree ? expanded : undefined}
            aria-label={expanded ? "Collapse device scopes" : "Expand device scopes"}
            className="flex h-6 w-5 shrink-0 items-center justify-center rounded-lg text-fg/muted enabled:cursor-pointer"
            disabled={!hasTree}
            onClick={() => setOpen(!open)}
            type="button"
          >
            <ChevronDownIcon
              className={`transition-transform ${hasTree ? "" : "opacity-0"} ${expanded ? "" : "-rotate-90"}`}
              size={12}
            />
          </button>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-baseline">
              <button
                className="min-w-0 max-w-full truncate rounded-lg text-left text-[0.92rem] font-semibold leading-6 text-text enabled:cursor-pointer"
                disabled={!hasTree}
                onClick={() => setOpen(!open)}
                type="button"
              >
                {name}
              </button>
            </div>
            {chips ? (
              <span className={`flex min-h-3 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.72rem] text-fg/muted ${textSwapMotionClassName}`}>
                {chips}
              </span>
            ) : null}
          </div>
        </div>
        {versionLabel}
        {/* One slot: what the device offers, or why it offers nothing; a change swaps it as a whole. */}
        <span className="flex shrink-0" key={slotKey} {...motion.motionKey(`device:actions:${slotKey}`)}>
          {/* A running operation keeps its label even after its device drops off, so the wait stays visible. */}
          {quiet ? (
            <span className="pr-1 text-[0.74rem] text-fg/muted">{quiet}</span>
          ) : blockedBy && !running ? (
            <span className="flex shrink-0" {...tooltip(blockedBy, { placement: "right" })}>{actions}</span>
          ) : actions}
        </span>
      </div>
      {expanded ? (
        <div className="pb-1 pt-0.5" {...motion.motionKey("device:tree")}>
          <WorkbenchReloadTree
            disabled={blocked}
            everything={selection === null}
            nodes={plan.tree}
            onPick={pick}
            pendingScopes={pending}
            picked={picked}
          />
        </div>
      ) : null}
      {shownError ? <p className="m-0 pl-6 pt-1 text-[0.74rem] leading-4 text-danger" {...motion.motionKey("device:error")}>{shownError}</p> : null}
    </section>
  );
}
