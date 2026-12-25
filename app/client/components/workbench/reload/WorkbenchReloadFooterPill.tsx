/*
 * Exports:
 * - default WorkbenchReloadFooterPill: the sidebar footer's reload control. This device's next action as one talking pill
 *   ("Reload", "Restart app", "↓3", "Refresh tab", "Resolve conflicts") joined to a devices button that opens the reload
 *   panel; the footer's indicators wrap the whole pill. With nothing to do, only the devices button shows. A dot cut
 *   into its corner says another device needs something.
 */
"use client";

import type { ReactNode } from "react";

import IconButton from "../../ui/IconButton";
import PrimaryButton from "../../ui/PrimaryButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { textSwapMotionClassName } from "../../../tailwind/enter-motion-classes";
import { sidebarPanelTab } from "../sidebar/sidebar-panel";
import WorkbenchCornerBadge, { SIDEBAR_TAB_ICON_SIZE } from "../sidebar/WorkbenchCornerBadge";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import WorkbenchSpinningBorder from "../WorkbenchSpinningBorder";
import { ArrowDownIcon, BotIcon, ComputerIcon, RefreshCwIcon } from "../workbench-icons";
import ReloadActionTip, { ReloadImpactDetails, UpdateImpactTip } from "./ReloadActionTip";
import { formatDeviceVersion } from "./reload-device";
import { useReloadRequest, type ReloadDeviceState } from "./use-reload-devices";
import { ReloadWords, updateMenu } from "./WorkbenchReloadDevice";
import ContextMenuCapability from "../ContextMenuCapability";

/** One fixed height so word and icon segments line up; the fill insets to leave the halo its gutter. */
const SEGMENT = "!h-8 !shrink-0 !py-0 [&>span:first-of-type]:!inset-[3px]";

const needsAttention = (device: ReloadDeviceState) =>
  Boolean(device.plan.reload || device.plan.update || device.plan.issue || device.running);
const restarts = (device: ReloadDeviceState) =>
  Boolean(device.plan.reload?.danger || device.plan.update?.impact?.restarts.length);

function DeviceAttention({ devices }: { devices: readonly ReloadDeviceState[] }) {
  return (
    <span className="flex w-72 max-w-[80vw] flex-col gap-1">
      <span>Every device's reloads and updates</span>
      {devices.map(device => {
        const { plan } = device;
        const update = plan.update;
        const reload = plan.reload;
        const scopes = update ? update.scopes : reload?.scopes ?? null;
        const impact = update ? update.impact : reload ?? null;
        const targetVersion = device.version && update && !update.blocked
          ? device.version.number + update.count : null;
        const versionText = device.version
          ? targetVersion !== null && targetVersion !== device.version.number
            ? `${formatDeviceVersion(device.version.number)} → ${formatDeviceVersion(targetVersion)}`
            : formatDeviceVersion(device.version.number)
          : null;
        const version = versionText !== null ? (
          <span className="shrink-0 font-numeric tabular-nums text-fg/muted">{versionText}</span>
        ) : null;
        const state = <>
          {device.running ?? (plan.issue ? "needs an agent" : null)}
          {update ? <span className="inline-flex shrink-0 items-center"><ArrowDownIcon size={12} />{update.count}</span> : null}
        </>;
        const detail = "min-w-0 break-words text-[0.72rem] leading-4 text-fg/muted";
        return (
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5" key={device.key}>
            <span className="font-semibold">{device.name}</span>
            {version}
            {state}
            {update || reload ? (
              <>
                {scopes?.length ? (
                  <span className={detail}>
                    {update ? "update & reload" : "reload"} <span className="font-mono">{scopes.join(", ")}</span>
                  </span>
                ) : update && scopes === null && !update.blocked ? (
                  <span className={detail}>what it reloads is unknown</span>
                ) : null}
                {update?.blocked ? <span className={detail}>{update.blocked}</span> : null}
                {impact ? <ReloadImpactDetails impact={impact} inline /> : null}
              </>
            ) : null}
          </span>
        );
      })}
    </span>
  );
}

function DevicesButton({ attention, devices, joined, afterDisabled, pressed, onOpen }: {
  attention: readonly ReloadDeviceState[];
  devices: readonly ReloadDeviceState[];
  joined: boolean;
  /** Beside a disabled segment the hairline goes; the disabled ring already draws that edge. */
  afterDisabled: boolean;
  pressed: boolean;
  onOpen: () => void;
}) {
  const glyph = (
    <WorkbenchCornerBadge
      badge={<span className={`size-full rounded-full transition-colors duration-surface ${attention.some(restarts) ? "bg-danger" : "bg-accent"}`} />}
      icon={<ComputerIcon size={SIDEBAR_TAB_ICON_SIZE} />}
      shown={attention.length > 0}
    />
  );
  const hover = devices.length ? <DeviceAttention devices={devices} /> : "Every device's reloads and updates";
  return joined ? (
    <PrimaryButton
      {...tooltip(hover, { placement: "top" })}
      aria-label="Open reloads and updates"
      aria-pressed={pressed}
      className={`${SEGMENT} !pl-2 !pr-2.5 ${afterDisabled ? "after:!hidden" : ""}`}
      onClick={onOpen}
      segment="end"
      shape="compact"
    >
      {glyph}
    </PrimaryButton>
  ) : (
    <IconButton
      aria-pressed={pressed}
      display="bare"
      label="Open reloads and updates"
      tooltip={hover}
      tooltipOptions={{ placement: "top" }}
      onClick={onOpen}
      shape="pill"
      size="small"
    >
      <span className="inline-flex items-center px-1.5">{glyph}</span>
    </IconButton>
  );
}

export default function WorkbenchReloadFooterPill({ local, remotes, tabOutOfDate, pressed, onOpen }: {
  local: ReloadDeviceState;
  remotes: readonly ReloadDeviceState[];
  /** The tab predates the running app and no pull is about to refresh it. */
  tabOutOfDate: boolean;
  /** The reload panel is showing. */
  pressed: boolean;
  onOpen: () => void;
}) {
  const shift = useNonTextInputShiftKey({ allowWhileTextInputFocused: true });
  const { request, requesting, error: requestError } = useReloadRequest();
  const { plan, ports } = local;
  const disabled = local.blockedBy !== null || requesting;
  const error = requestError || local.error;
  const update = plan.update && !plan.update.blocked && !plan.issue ? plan.update : null;
  const blockable = !local.running && Boolean(plan.reload || update || plan.issue && local.resolve);
  const explanation = error ? <span className="text-danger">{error}</span> : blockable ? local.blockedBy : null;
  const attention = [...plan.issue && !local.resolve ? [local] : [], ...remotes.filter(needsAttention)];

  const main: ReactNode = (() => {
    if (local.running) {
      return <PrimaryButton className={SEGMENT} disabled segment="start" shape="compact">{local.running}</PrimaryButton>;
    }
    if (plan.issue && local.resolve) {
      return (
        <PrimaryButton className={SEGMENT} disabled={disabled} onClick={local.resolve} segment="start" shape="compact" tone="attention">
          <BotIcon className="mr-1" size={14} />{plan.issue === "failure" ? "Resolve issues" : "Resolve conflicts"}
        </PrimaryButton>
      );
    }
    if (plan.reload || update) {
      const pullOnly = shift;
      const updateDanger = Boolean(update && !pullOnly && (update.danger || plan.reload?.danger));
      return <>
        {plan.reload ? (
          <PrimaryButton
            {...tooltip(<ReloadActionTip plan={plan.reload} />, { placement: "top" })}
            className={SEGMENT}
            disabled={disabled}
            holdToConfirmMs={plan.reload.holdMs}
            onClick={() => request(ports.reloadAll)}
            segment="start"
            shape="compact"
            tone={plan.reload.danger ? "danger" : "default"}
          >
            <ReloadWords reload={plan.reload} />
          </PrimaryButton>
        ) : null}
        {update ? (
          <ContextMenuCapability
            menu={disabled ? null : updateMenu({ update, reload: plan.reload, onUpdate: reloadAfter => request(() => ports.pull(reloadAfter)) })}
            tapOpens
          >
            <PrimaryButton
              {...tooltip(<UpdateImpactTip plan={update} version={local.version?.number ?? null} />, { placement: "top" })}
              className={SEGMENT}
              disabled={disabled}
              holdToConfirmMs={updateDanger ? Math.max(update.holdMs, plan.reload?.holdMs ?? 0) : update.holdMs}
              onClick={() => request(() => ports.pull(!pullOnly))}
              segment={plan.reload ? "middle" : "start"}
              shape="compact"
              tone={updateDanger ? "danger" : "default"}
            >
              <ArrowDownIcon size={14} />
              <span className="ml-0.5">{pullOnly ? `Pull ${update.count}` : plan.reload ? update.count : `Update ${update.count}`}</span>
            </PrimaryButton>
          </ContextMenuCapability>
        ) : null}
      </>;
    }
    if (tabOutOfDate) {
      return (
        <PrimaryButton className={SEGMENT} onClick={() => window.location.reload()} segment="start" shape="compact">
          <RefreshCwIcon className="mr-1" size={14} />Refresh tab
        </PrimaryButton>
      );
    }
    return null;
  })();

  const mainKind = local.running ? `running:${local.running}` : plan.issue && local.resolve ? "issue"
    : plan.reload || update ? "reload" : tabOutOfDate ? "refresh" : null;
  const pill = <>
    {main ? (
      <span className={`flex ${textSwapMotionClassName}`} key={mainKind}>
        {explanation ? <span className="flex" {...tooltip(explanation, { placement: "top" })}>{main}</span> : main}
      </span>
    ) : null}
    <DevicesButton
      afterDisabled={Boolean(local.running)}
      attention={attention}
      devices={[local, ...remotes]}
      joined={main !== null}
      onOpen={onOpen}
      pressed={pressed}
    />
  </>;
  return local.running ? (
    <span {...sidebarPanelTab("reload")} className="relative isolate flex h-8 shrink-0 items-center">
      <WorkbenchSpinningBorder radius="50cqb" />
      {pill}
    </span>
  ) : <span {...sidebarPanelTab("reload")} className="flex shrink-0 items-center">{pill}</span>;
}
