/*
 * Exports:
 * - default WorkbenchWebSearchSettings: the selected daemon's agent web search: install the OpenCode runtime it runs through, then
 *   turn each search provider on or off; searches use one that's on.
 */
"use client";

import { useCallback } from "react";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { WebSearchSettings } from "workbench-shared/workbench/web/web-search-settings";
import ChoicePill from "../ui/ChoicePill";
import ProviderRuntimeStatusRow from "./ProviderRuntimeStatusRow";
import SettingsRecheckButton from "./SettingsRecheckButton";
import useDaemonCheck from "./use-daemon-check";
import useProviderRuntimes from "./use-provider-runtimes";
import WorkbenchSettingsStatusRow from "./WorkbenchSettingsStatusRow";

const LABEL = "Web search";

function WebSearchProviderRow({ daemon }: { daemon: WorkbenchDaemonClient }) {
  const read = useCallback(async () => (await daemon.webSearch.read()).settings, [daemon]);
  const { value: settings, busy, checking, error, check, act } = useDaemonCheck<WebSearchSettings>(read, "Web search check failed.");
  const recheck = <SettingsRecheckButton subject="web search" checking={checking} onClick={check} />;
  if (settings?.state !== "ready") {
    const failed = settings?.state === "unavailable" || (!settings && Boolean(error));
    return <WorkbenchSettingsStatusRow label={LABEL} tone={failed ? "failed" : "pending"} status={failed ? "Unavailable" : "Checking"}
      detail={settings?.state === "unavailable" ? settings.reason : "Checking this daemon's search providers..."} error={error}>
      {recheck}
    </WorkbenchSettingsStatusRow>;
  }
  const excluded = new Set(settings.excluded);
  const onCount = settings.providers.filter(provider => !excluded.has(provider.id)).length;
  const toggle = (id: string) => {
    const next = excluded.has(id) ? settings.excluded.filter(other => other !== id) : [...settings.excluded, id];
    act(async () => (await daemon.webSearch.update(next)).settings);
  };
  return <WorkbenchSettingsStatusRow label={LABEL} tone="ready" status="Ready · via OpenCode"
    detail="Agents search with wb web search, sticking with one provider that's on until it fails or finds nothing." error={error}
    body={<div aria-label="Search providers" className="mt-2 flex flex-wrap gap-1.5" role="group">
      {settings.providers.map(provider => {
        const on = !excluded.has(provider.id);
        return <ChoicePill aria-pressed={on} key={provider.id} look={{ kind: "option", size: "comfortable", idle: "outline" }}
          disabled={busy !== null || (on && onCount === 1)} onClick={() => toggle(provider.id)} selected={on}>
          <span>{provider.name}</span>
        </ChoicePill>;
      })}
    </div>}>
    {recheck}
  </WorkbenchSettingsStatusRow>;
}

export default function WorkbenchWebSearchSettings({ daemon }: { daemon: WorkbenchDaemonClient }) {
  const runtimes = useProviderRuntimes(daemon);
  const openCode = runtimes.snapshot?.data.find(status => status.provider === "opencode") ?? null;
  const installing = runtimes.installing.has("opencode");
  if (!openCode) {
    return <WorkbenchSettingsStatusRow label={LABEL} tone={runtimes.error ? "failed" : "pending"}
      status={runtimes.error ? "Check failed" : "Checking"} detail="Checking this daemon's OpenCode runtime..." error={runtimes.error}>
      <SettingsRecheckButton subject="web search" checking={runtimes.checking} onClick={runtimes.check} />
    </WorkbenchSettingsStatusRow>;
  }
  if (openCode.state !== "ready" || installing) {
    return <ProviderRuntimeStatusRow label={LABEL} runtime={openCode} installing={installing} checking={runtimes.checking}
      purpose="let agents search the web through it" onInstall={() => runtimes.install("opencode")} onRecheck={runtimes.check} />;
  }
  return <WebSearchProviderRow daemon={daemon} />;
}
