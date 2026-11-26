/*
 * Exports:
 * - default WorkbenchWebSearchSettings: the selected daemon's agent web search: install the OpenCode runtime it runs through, then
 *   pick which search provider agents use, or Random to rotate between them.
 */
"use client";

import { useCallback } from "react";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { WebSearchSettings } from "workbench-shared/workbench/web/web-search-settings";
import RadioRow from "../ui/RadioRow";
import ProviderRuntimeStatusRow from "./ProviderRuntimeStatusRow";
import SettingsRecheckButton from "./SettingsRecheckButton";
import useDaemonCheck from "./use-daemon-check";
import useProviderRuntimes from "./use-provider-runtimes";
import WorkbenchSettingsStatusRow from "./WorkbenchSettingsStatusRow";

const LABEL = "Web search";
const RANDOM = "random";

function WebSearchProviderRow({ daemon }: { daemon: WorkbenchDaemonClient }) {
  const read = useCallback(async () => (await daemon.webSearch.read()).settings, [daemon]);
  const { value: settings, busy, checking, error, check, act } = useDaemonCheck<WebSearchSettings>(read, "Web search check failed.");
  const choose = (provider: string) => {
    act(async () => (await daemon.webSearch.update(provider === RANDOM ? null : provider)).settings);
  };
  const recheck = <SettingsRecheckButton subject="web search" checking={checking} onClick={check} />;
  if (settings?.state !== "ready") {
    const failed = settings?.state === "unavailable" || (!settings && Boolean(error));
    return <WorkbenchSettingsStatusRow label={LABEL} tone={failed ? "failed" : "pending"} status={failed ? "Unavailable" : "Checking"}
      detail={settings?.state === "unavailable" ? settings.reason : "Checking this daemon's search providers..."} error={error}>
      {recheck}
    </WorkbenchSettingsStatusRow>;
  }
  return <WorkbenchSettingsStatusRow label={LABEL} tone="ready" status="Ready · via OpenCode"
    detail="Agents search with wb web search. Random rotates between providers and steps around rate limits." error={error}
    body={<div className="mt-2 max-w-full overflow-x-auto">
      <RadioRow ariaLabel="Search provider" size="comfortable" disabled={busy !== null} value={settings.selection ?? RANDOM}
        onChange={choose} options={[
          { value: RANDOM, label: "Random", tooltip: "Each search picks a provider" },
          ...settings.providers.map(provider => ({ value: provider.id, label: provider.name })),
        ]} />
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
