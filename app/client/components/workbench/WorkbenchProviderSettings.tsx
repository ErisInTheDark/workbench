/*
 * Exports:
 * - default WorkbenchProviderSettings: one row per provider on the selected daemon: install its Workbench-managed runtime when it has one
 *   (through the daemon's shared runtime store, so other rows see the same installs), sign its accounts in and out, and edit its
 *   user-configured models and providers.
 */
"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { DaemonId } from "workbench-shared/workbench/identity";
import { installedProviderKeys, type WorkbenchProviderKey } from "workbench-shared/workbench/provider/provider-registrations";
import {
  ProviderRuntimeKeySchema, type ProviderRuntimeKey, type ProviderRuntimeStatus,
} from "workbench-shared/workbench/provider/provider-runtime";
import ProviderAccountController, { type ProviderAccountState } from "../../workbench/ProviderAccountController";
import { AccountName } from "../../workbench/account-name";
import { providerLabels } from "../../workbench/provider-labels";
import { iconButtonClassName } from "../ui/IconButton";
import PressDragMenu from "../ui/PressDragMenu";
import PrimaryButton from "../ui/PrimaryButton";
import ProviderRuntimeStatusRow from "./ProviderRuntimeStatusRow";
import ProviderCustomModelsController from "../../workbench/ProviderCustomModelsController";
import type { ProviderKeyTarget } from "./ProviderKeyForm";
import ProviderSignInPanel from "./ProviderSignInPanel";
import SettingsRecheckButton from "./SettingsRecheckButton";
import { IconLabel, SettingsMenuItem } from "./settings-row-labels";
import useProviderRuntimes from "./use-provider-runtimes";
import { KeyRoundIcon, KeyRoundOffIcon, MoreVerticalIcon } from "./workbench-icons";
import WorkbenchSettingsStatusRow, { type WorkbenchSettingsStatusTone } from "./WorkbenchSettingsStatusRow";
import WorkbenchAccountName from "./WorkbenchAccountName";
import { useWorkbenchWorkspace } from "./WorkbenchWorkspaceContext";


interface RowView { tone: WorkbenchSettingsStatusTone; status: string; detail: string }

/** The provider's Workbench-installed runtime key, or null when it ships with the checkout. */
function runtimeKey(provider: WorkbenchProviderKey): ProviderRuntimeKey | null {
  const parsed = ProviderRuntimeKeySchema.safeParse(provider);
  return parsed.success ? parsed.data : null;
}

function accountView(provider: WorkbenchProviderKey, account: ProviderAccountState, runtime: ProviderRuntimeStatus | null): RowView {
  const label = providerLabels[provider];
  const build = runtime ? ` · ${runtime.version}` : "";
  const primary = account.snapshot?.integrations.find(integration => integration.primary) ?? null;
  if (account.snapshot?.attempt?.state === "pending") {
    return { tone: "pending", status: "Signing in", detail: `Finish signing in to ${label} below.` };
  }
  if (!account.snapshot) {
    return account.error
      ? { tone: "failed", status: "Check failed", detail: `Couldn't check ${label}'s sign-in on this daemon.` }
      : { tone: "pending", status: "Checking", detail: `Checking ${label}'s sign-in...` };
  }
  if (primary?.signedIn) {
    return { tone: "ready", status: `Signed in${build}`, detail: `Threads use this daemon's ${label} sign-in.` };
  }
  return { tone: "action", status: `Not signed in${build}`, detail: `Sign in to use ${label} in threads on this daemon.` };
}

function ProviderRow({ provider, runtime, installing, checking, account, controller, models, onInstall, onRecheck }: {
  provider: WorkbenchProviderKey;
  models: ProviderCustomModelsController;
  /** Null for providers without a Workbench-installed runtime. */
  runtime: ProviderRuntimeStatus | null;
  installing: boolean;
  checking: boolean;
  account: ProviderAccountState;
  controller: ProviderAccountController;
  onInstall: () => void;
  onRecheck: () => void;
}) {
  const [keyTarget, setKeyTarget] = useState<ProviderKeyTarget | null>(null);
  const modelState = useSyncExternalStore(models.subscribe, models.getSnapshot, models.getSnapshot);
  const label = providerLabels[provider];
  const runtimeReady = !runtime || (runtime.state === "ready" && !installing);
  if (!runtimeReady && runtime) {
    return <ProviderRuntimeStatusRow label={label} runtime={runtime} installing={installing} checking={checking}
      purpose="use it in threads on this daemon" onInstall={onInstall} onRecheck={onRecheck} />;
  }
  const recheck = <SettingsRecheckButton subject={label} checking={checking} onClick={onRecheck} />;
  const { snapshot, busy } = account;
  const primary = snapshot?.integrations.find(integration => integration.primary) ?? null;
  const attempt = snapshot?.attempt ?? null;
  const pending = attempt?.state === "pending";
  const [signInMethod, ...otherMethods] = primary?.methods.filter(method => method.kind === "browser") ?? [];
  const keyMethods = primary?.methods.filter(method => method.kind === "key") ?? [];
  const menu = primary ? [
    ...otherMethods.map(method => ({
      id: `browser:${method.id}`,
      content: <SettingsMenuItem icon={<KeyRoundIcon />}>Sign in with {method.label}</SettingsMenuItem>,
    })),
    ...keyMethods.map(method => ({
      id: `key:${method.id}`,
      content: <SettingsMenuItem icon={<KeyRoundIcon />}>{keyMethods.length > 1 ? `Use ${method.label}…` : "Use an API key…"}</SettingsMenuItem>,
    })),
    ...primary.signedIn ? [{ id: "sign-out", content: <SettingsMenuItem icon={<KeyRoundOffIcon />}>Sign out</SettingsMenuItem> }] : [],
  ] : [];
  const view = accountView(provider, account, runtime);
  const error = account.error || (attempt?.state === "failed" ? attempt.error ?? "" : "");
  return <WorkbenchSettingsStatusRow label={label} tone={view.tone} status={view.status} detail={view.detail} error={error}
    body={<ProviderSignInPanel provider={provider} controller={controller} busy={busy} attempt={attempt}
      integrations={snapshot?.integrations.filter(integration => !integration.primary) ?? []}
      models={modelState.snapshot ? models : null} keyTarget={keyTarget} onKeyDone={() => setKeyTarget(null)} />}>
    {primary?.signedIn && primary.accountLabel
      ? <WorkbenchAccountName name={AccountName.mask(primary.accountLabel)} className="text-[0.78em] text-success" />
      : null}
    {primary && signInMethod && !primary.signedIn && !pending ? <PrimaryButton shape="compact" disabled={busy}
      onClick={() => { void controller.start(provider, primary.id, signInMethod.id); }}>
      <IconLabel icon={<KeyRoundIcon size={14} />}>Sign in</IconLabel>
    </PrimaryButton> : null}
    {recheck}
    {menu.length ? <PressDragMenu label={`More for ${label}`} tooltip="More actions" items={menu} align="end" disabled={busy || pending}
      triggerAppearance="plain" triggerClassName={iconButtonClassName({ size: "small", display: "hover-border" })}
      onSelect={id => {
        if (!primary) return;
        const [kind, methodId] = id.split(":", 2) as [string, string | undefined];
        if (kind === "sign-out") void controller.signOut(provider, primary.id);
        else if (kind === "browser" && methodId) void controller.start(provider, primary.id, methodId);
        else if (kind === "key" && methodId) {
          const method = keyMethods.find(candidate => candidate.id === methodId);
          setKeyTarget({ integrationId: primary.id, methodId, label: `${primary.label} ${method?.label ?? "API key"}` });
        }
      }}>
      <MoreVerticalIcon className="size-4" />
    </PressDragMenu> : null}
  </WorkbenchSettingsStatusRow>;
}

export default function WorkbenchProviderSettings({ daemon, daemonId }: { daemon: WorkbenchDaemonClient; daemonId: DaemonId }) {
  const workspace = useWorkbenchWorkspace();
  const runtimes = useProviderRuntimes(daemon);
  const accounts = useMemo(() => new ProviderAccountController(daemon.providerAccounts), [daemon]);
  useEffect(() => () => accounts.dispose(), [accounts]);
  const customModels = useMemo(() => Object.fromEntries(installedProviderKeys.map(provider =>
    [provider, new ProviderCustomModelsController({
      ...daemon.providerCustomModels,
      catalogue: async (key, forceRefresh) => (await daemon.models.list(key, { forceRefresh })).data,
    }, provider)])) as Record<WorkbenchProviderKey, ProviderCustomModelsController>, [daemon]);
  useEffect(() => () => { for (const models of Object.values(customModels)) models.dispose(); }, [customModels]);
  useEffect(() => workspace.onThreadEvent((notification, harness, source) => {
    if (source !== daemonId || notification.method !== "models/updated") return;
    const provider = installedProviderKeys.find(key => key === harness);
    if (provider) void customModels[provider].refreshCatalogue();
  }), [workspace, daemonId, customModels]);
  const states = useSyncExternalStore(accounts.subscribe, accounts.getSnapshot, accounts.getSnapshot);
  const runtimeOf = (provider: WorkbenchProviderKey) => {
    const key = runtimeKey(provider);
    return key ? runtimes.snapshot?.data.find(status => status.provider === key) ?? null : null;
  };
  // Accounts are read through each provider's own executable, so runtime providers wait until theirs is ready.
  const readyKey = installedProviderKeys.filter(provider => {
    const key = runtimeKey(provider);
    return !key || (runtimeOf(provider)?.state === "ready" && !runtimes.installing.has(key));
  }).join(",");
  useEffect(() => {
    for (const provider of readyKey ? readyKey.split(",") as WorkbenchProviderKey[] : []) {
      void accounts.refresh(provider);
      void customModels[provider].refresh();
    }
  }, [accounts, customModels, readyKey]);
  const recheck = (provider: WorkbenchProviderKey) => {
    runtimes.check();
    if (!readyKey.split(",").includes(provider)) return;
    void accounts.refresh(provider);
    void customModels[provider].refresh();
  };

  if (!runtimes.snapshot) {
    return <WorkbenchSettingsStatusRow label="Providers" tone={runtimes.error ? "failed" : "pending"}
      status={runtimes.error ? "Check failed" : "Checking"} detail="Checking this daemon's providers..." error={runtimes.error}>
      <SettingsRecheckButton subject="providers" checking={runtimes.checking} onClick={runtimes.check} />
    </WorkbenchSettingsStatusRow>;
  }
  return <>
    {installedProviderKeys.map(provider => {
      const key = runtimeKey(provider);
      return <ProviderRow key={provider} provider={provider} runtime={runtimeOf(provider)}
        installing={key !== null && runtimes.installing.has(key)} checking={runtimes.checking}
        account={states[provider] ?? accounts.state(provider)} controller={accounts}
        models={customModels[provider]}
        onInstall={() => { if (key) runtimes.install(key); }} onRecheck={() => recheck(provider)} />;
    })}
    {runtimes.error ? <p role="alert" className="m-0 px-3 text-[0.78em] leading-[1.55] text-danger">{runtimes.error}</p> : null}
  </>;
}
