/*
 * Exports:
 * - default ProviderIntegrationList: a provider harness's sub-providers as one searchable, scrolling list built like the todo list:
 *   each row connects or disconnects its account and opens to its models (the ones it comes with plus the user's config and
 *   Workbench's additions), renamed in place, hidden, restored or added through a trailing blank row. New providers are added
 *   beside the list; their name, base URL and API style then live in their rows.
 */
"use client";

import { useState, useSyncExternalStore, type ReactNode } from "react";
import type { ProviderAccountIntegration } from "workbench-shared/workbench/provider/provider-account-sign-in";
import {
  CustomModelIdSchema, ProviderApiStyleSchema,
  type CustomModelProvider, type ProviderApiStyle, type ProviderCustomModelEdit,
} from "workbench-shared/workbench/provider/provider-custom-models";
import type ProviderAccountController from "../../workbench/ProviderAccountController";
import type ProviderCustomModelsController from "../../workbench/ProviderCustomModelsController";
import type { ProviderCatalogueModel } from "../../workbench/ProviderCustomModelsController";
import { AccountName } from "../../workbench/account-name";
import { useControlState } from "../ui/control-state";
import Disclosure from "../ui/Disclosure";
import IconButton, { iconButtonClassName } from "../ui/IconButton";
import PressDragMenu from "../ui/PressDragMenu";
import RadioRow from "../ui/RadioRow";
import { tooltip } from "../ui/tooltip-attributes";
import LiveTextField, { InlineTextField, liveRowClassNames as row } from "./LiveTextField";
import ProviderKeyForm from "./ProviderKeyForm";
import { SettingsMenuItem } from "./settings-row-labels";
import {
  ChevronDownIcon, EyeOffIcon, FileImportIcon, KeyRoundIcon, KeyRoundOffIcon, LinkIcon, PlusIcon, SearchIcon, SquarePenIcon, Undo2Icon, XIcon,
} from "./workbench-icons";
import WorkbenchAccountName from "./WorkbenchAccountName";

type Apply = (edits: ProviderCustomModelEdit[]) => Promise<boolean>;
type Row = { id: string; label: string; integration: ProviderAccountIntegration | null; config: CustomModelProvider | null; catalogue: ProviderCatalogueModel[] };
/** One model as the list shows it: the provider's own, from the user's config, or added in Workbench. */
type ModelLine = { id: string; name: string | null; yours: boolean; workbench: boolean; hidden: boolean };
/** A provider added here but not saved yet: it needs a base URL first; its models are sent with it. */
type Draft = { id: string; name: string | null; models: readonly string[] };

const apiStyleOptions = ProviderApiStyleSchema.options.map(value => ({
  value, label: { "openai-chat": "OpenAI chat", "openai-responses": "OpenAI responses", anthropic: "Anthropic" }[value],
}));
const nested = "ml-7 flex flex-col";

/**
 * The permanent id Workbench gives a provider it registers: `wb_` and a simplified name, numbered when taken. Users only see
 * names, and renaming never changes the id, so saved model picks keep pointing at it.
 */
function providerIdFor(name: string, taken: (id: string) => boolean) {
  const base = `wb_${name.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "") || "provider"}`;
  let id = base;
  for (let suffix = 2; taken(id); suffix++) id = `${base}_${suffix}`;
  return id;
}

function modelLines(entry: Row): ModelLine[] {
  const lines = new Map<string, ModelLine>();
  for (const model of entry.catalogue) {
    const id = model.id.slice(entry.id.length + 1);
    lines.set(id, { id, name: model.displayName, yours: false, workbench: false, hidden: model.hidden });
  }
  for (const model of entry.config?.models ?? []) {
    const current = lines.get(model.id);
    lines.set(model.id, {
      id: model.id, name: model.name ?? current?.name ?? null, yours: model.sources.length > 0, workbench: model.workbench,
      hidden: model.erased || (current?.hidden ?? false),
    });
  }
  return [...lines.values()].sort((left, right) => (left.name ?? left.id).localeCompare(right.name ?? right.id));
}

function ModelRow({ providerId, line, busy, apply }: { providerId: string; line: ModelLine; busy: boolean; apply: Apply | null }) {
  const ref = { providerId, modelId: line.id };
  const edit = (change: ProviderCustomModelEdit) => { void apply?.([change]); };
  // The live catalogue already holds Workbench's additions, so Workbench's own entries are the ones no config file defines;
  // removing one that renamed a built-in model just brings its own name back.
  const own = line.workbench && !line.yours;
  const origin = line.yours ? { label: "From your opencode.json", icon: <FileImportIcon size={14} /> }
    : own ? { label: "Added in Workbench", icon: <SquarePenIcon size={14} /> } : null;
  return <li className={`${row.row} hover:bg-fg/4 focus-within:bg-fg/5`}>
    <span className={row.marker}>
      {origin ? <span aria-label={origin.label} {...tooltip(origin.label)}>{origin.icon}</span> : null}
    </span>
    {apply && !line.hidden
      ? <span className="min-w-[4ch] max-w-[60%] shrink">
        <LiveTextField fit className={row.dotted} ariaLabel={`${line.id} name`} placeholder={line.id} value={line.name ?? ""}
          spellCheck={false} onSave={text => edit(text ? { kind: "setModel", ...ref, name: text } : { kind: "resetModel", ...ref })} />
      </span>
      : <span className={`${row.text} flex-none truncate ${line.hidden ? "text-fg/muted line-through" : ""}`}>{line.name ?? line.id}</span>}
    <span className={`
      min-w-0 flex-1 truncate py-1 pl-2 font-mono text-[0.8em] leading-[1.72] text-fg/muted
      ${line.hidden ? "line-through" : ""}
    `}>{line.id}</span>
    {!apply ? null : line.hidden
      ? <IconButton size="small" display="hover-border" label={`Restore ${line.id}`} disabled={busy} onClick={() => edit({ kind: "resetModel", ...ref })}>
        <Undo2Icon size={16} />
      </IconButton>
      : <span className={`flex shrink-0 items-center ${row.reveal}`}>
        {line.workbench && line.yours ? <IconButton size="small" display="hover-border" label={`Undo rename of ${line.id}`} disabled={busy}
          onClick={() => edit({ kind: "resetModel", ...ref })}><Undo2Icon size={16} /></IconButton> : null}
        {own
          ? <IconButton size="small" display="hover-border" tone="danger" label={`Remove ${line.id}`} disabled={busy}
            onClick={() => edit({ kind: "resetModel", ...ref })}><XIcon size={16} /></IconButton>
          : <IconButton size="small" display="hover-border" label={`Hide ${line.id}`} disabled={busy}
            onClick={() => edit({ kind: "eraseModel", ...ref })}><EyeOffIcon size={16} /></IconButton>}
      </span>}
  </li>;
}

/** A blank row: once it holds text, Enter or leaving turns it into an entry; Escape clears it. */
function BlankRow({ label, issue, onAdd, as = "li" }: {
  label: string; issue: (text: string) => string; onAdd: (text: string) => void; as?: "li" | "div";
}) {
  const [blank, setBlank] = useState({ key: 0, text: "", refocus: false });
  const problem = blank.text.trim() ? issue(blank.text.trim()) : "";
  const commit = (refocus: boolean) => {
    const text = blank.text.trim();
    if (!text || problem) return;
    setBlank(current => ({ key: current.key + 1, text: "", refocus }));
    onAdd(text);
  };
  const Tag = as;
  return <>
    <Tag className={`${row.row} focus-within:bg-fg/5`} key={`new-${blank.key}`}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) commit(false); }}>
      <span aria-hidden="true" className={`${row.marker} opacity-60`}><PlusIcon size={14} /></span>
      <InlineTextField ariaLabel={label} autoFocus={blank.refocus} draft={blank.text} placeholder={label} spellCheck={false}
        onCommit={() => undefined} onDraft={text => setBlank(current => ({ ...current, text }))} onEnter={() => commit(true)}
        onRevert={() => setBlank(current => ({ ...current, text: "" }))} />
    </Tag>
    {problem ? <Tag className="ml-8 text-[0.78em] text-fg/muted">{problem}</Tag> : null}
  </>;
}


/** A labelled setting row inside an open provider: Base URL or API style. */
function SettingRow({ label, icon, children }: { label: string; icon: ReactNode; children: ReactNode }) {
  return <li className={`${row.row} items-center hover:bg-fg/4 focus-within:bg-fg/5`}>
    <span aria-hidden="true" className={row.marker}>{icon}</span>
    <span className={`${row.text} w-20 flex-none text-fg/muted`}>{label}</span>
    {children}
  </li>;
}

/** A registered provider's endpoint. A draft saves once it has a base URL, taking its name and models with it. */
function ProviderSettings({ entry, draft, busy, apply }: { entry: Row; draft: Draft | null; busy: boolean; apply: Apply }) {
  const endpoint = entry.config?.endpoint ?? null;
  const [apiStyle, setApiStyle] = useState<ProviderApiStyle>(endpoint?.apiStyle ?? "openai-chat");
  const save = (style: ProviderApiStyle, url: string) => {
    if (!url) return;
    void apply([
      { kind: "setProvider", providerId: entry.id, custom: true, name: draft ? draft.name : entry.config?.name ?? null, endpoint: { apiStyle: style, baseUrl: url } },
      ...draft?.models.map(modelId => ({ kind: "setModel", providerId: entry.id, modelId, name: null }) satisfies ProviderCustomModelEdit) ?? [],
    ]);
  };
  return <>
    <SettingRow label="Base URL" icon={<LinkIcon size={14} />}>
      <LiveTextField className={row.dotted} ariaLabel="Base URL" spellCheck={false} placeholder="https://api.example.com/v1"
        value={endpoint?.baseUrl ?? ""} onSave={url => save(apiStyle, url)} />
    </SettingRow>
    <SettingRow label="API style" icon={null}>
      <RadioRow<ProviderApiStyle> ariaLabel="API style" value={apiStyle} disabled={busy} options={apiStyleOptions}
        onChange={style => { setApiStyle(style); save(style, endpoint?.baseUrl ?? ""); }} />
    </SettingRow>
  </>;
}

/** Every way to connect a provider: one method is its own key button; several share one key button's menu. */
function ConnectMethods({ integration, label, busy, onKey, onBrowser }: {
  integration: ProviderAccountIntegration;
  label: string;
  busy: boolean;
  onKey: (methodId: string) => void;
  onBrowser: (methodId: string) => void;
}) {
  const choose = (methodId: string) => {
    const method = integration.methods.find(candidate => candidate.id === methodId);
    if (method?.kind === "key") onKey(method.id);
    else if (method) onBrowser(method.id);
  };
  const [only, ...rest] = integration.methods;
  if (!only) return null;
  if (!rest.length) {
    return <IconButton size="small" display="hover-border" disabled={busy} onClick={() => choose(only.id)}
      label={only.kind === "key" ? `Connect ${label} with ${only.label}` : `Sign in to ${label} with ${only.label}`}>
      <KeyRoundIcon size={16} />
    </IconButton>;
  }
  return <PressDragMenu label={`Connect ${label}`} align="end" disabled={busy} onSelect={choose}
    triggerAppearance="plain" triggerClassName={iconButtonClassName({ size: "small", display: "hover-border" })}
    items={integration.methods.map(method => ({ id: method.id, content: <SettingsMenuItem icon={<KeyRoundIcon />}>{method.label}</SettingsMenuItem> }))}>
    <KeyRoundIcon size={16} />
  </PressDragMenu>;
}

function ProviderRow({ entry, draft, provider, accounts, busy, apply, open, onToggle, onDraft }: {
  entry: Row;
  draft: Draft | null;
  provider: string;
  accounts: ProviderAccountController;
  busy: boolean;
  apply: Apply | null;
  open: boolean;
  onToggle: () => void;
  onDraft: (draft: Draft) => void;
}) {
  const [keyMethodId, setKeyMethod] = useState<string | null>(null);
  const { config } = entry;
  // OpenCode creates a provider's key integration once its config loads, so a provider Workbench registered can take its key
  // before that integration shows up here.
  const integration = entry.integration ?? (config?.custom && !draft
    ? { id: entry.id, label: entry.label, primary: false, signedIn: false, accountLabel: null, methods: [{ id: "key", label: "API key", kind: "key" as const }] }
    : null);
  const lines = draft ? draft.models.map((id): ModelLine => ({ id, name: null, yours: false, workbench: true, hidden: false })) : modelLines(entry);
  const shown = lines.filter(line => !line.hidden);
  const hidden = lines.filter(line => line.hidden);
  const keyMethod = integration?.methods.find(method => method.id === keyMethodId && method.kind === "key") ?? null;
  const needsKey = Boolean(config?.custom && !integration?.signedIn);
  const erased = Boolean(config?.erased);
  // A draft keeps its models until its base URL saves it; everything else goes straight to the daemon.
  const modelApply: Apply | null = draft ? async edits => {
    let models = [...draft.models];
    for (const edit of edits) {
      if (edit.kind === "setModel" && !models.includes(edit.modelId)) models = [...models, edit.modelId];
      if (edit.kind === "resetModel") models = models.filter(id => id !== edit.modelId);
    }
    onDraft({ ...draft, models });
    return true;
  } : apply;
  const modelRow = (line: ModelLine) => <ModelRow key={line.id} providerId={entry.id} line={line} busy={busy} apply={modelApply} />;
  const button = (label: string, icon: ReactNode, onClick: () => void, tone: "danger" | undefined = undefined) =>
    <IconButton size="small" display="hover-border" label={label} tone={tone} disabled={busy} onClick={onClick}>{icon}</IconButton>;
  const renameInline = apply && config?.custom;
  const label = draft ? draft.name ?? draft.id : entry.label;
  const rename = (text: string) => {
    if (draft) onDraft({ ...draft, name: text || null });
    else if (apply && config?.endpoint?.apiStyle && config.endpoint.baseUrl) {
      void apply([{ kind: "setProvider", providerId: entry.id, custom: true, name: text || null,
        endpoint: { apiStyle: config.endpoint.apiStyle, baseUrl: config.endpoint.baseUrl } }]);
    }
  };
  return <>
    <li className={`${row.row} hover:bg-fg/4 focus-within:bg-fg/5`}>
      <button type="button" aria-expanded={open} aria-label={`${open ? "Close" : "Open"} ${label}`} disabled={erased} onClick={onToggle}
        className={`${row.marker} rounded-md hover:bg-fg/7 hover:text-text disabled:opacity-0`}>
        <ChevronDownIcon size={14} className={`transition ${open ? "" : "-rotate-90"}`} />
      </button>
      {/* Name and account centre on each other: the account's truncating label has no usable text baseline. */}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {renameInline
          ? <span className="flex min-w-0 items-baseline">
            <LiveTextField fit className={row.dotted} ariaLabel={`${entry.id} name`} placeholder={entry.id}
              value={draft ? draft.name ?? "" : config?.name ?? ""} spellCheck={false} onSave={rename} />
            {shown.length ? <span className="ml-2 flex-none text-[0.86em] text-fg/muted">{shown.length === 1 ? "1 model" : `${shown.length} models`}</span> : null}
          </span>
          : <button type="button" disabled={erased} onClick={onToggle}
            className={`${row.text} max-w-[60%] flex-none! truncate text-left disabled:cursor-default`}>
            <span className={erased ? "text-fg/muted line-through" : ""}>{label}</span>
            {shown.length ? <span className="ml-2 text-fg/muted">{shown.length === 1 ? "1 model" : `${shown.length} models`}</span> : null}
          </button>}
        <span className="flex flex-none items-center text-[0.86em]">
          {integration?.signedIn
            ? <span className="flex items-center text-success">{integration.accountLabel ? <WorkbenchAccountName name={AccountName.mask(integration.accountLabel)} /> : "Connected"}</span>
            : needsKey ? <span className="text-attention">Needs an API key</span> : null}
        </span>
      </span>
      <span className={`flex shrink-0 items-center ${erased || needsKey ? "" : row.reveal}`}>
        {erased ? button(`Restore ${label}`, <Undo2Icon size={16} />, () => { void apply?.([{ kind: "resetProvider", providerId: entry.id }]); })
          : integration?.signedIn ? button(`Disconnect ${label}`, <KeyRoundOffIcon size={16} />, () => { void accounts.signOut(provider, integration.id); })
            : integration ? <ConnectMethods integration={integration} label={label} busy={busy}
              onKey={method => setKeyMethod(current => current === method ? null : method)}
              onBrowser={method => { void accounts.start(provider, integration.id, method); }} /> : null}
        {apply && config && !erased && config.custom
          ? button(`Remove ${label}`, <XIcon size={16} />, () => { void apply([{ kind: "resetProvider", providerId: entry.id }]); }, "danger") : null}
        {apply && config && !erased && !config.custom && config.sources.length
          ? button(`Hide ${label}`, <EyeOffIcon size={16} />, () => { void apply([{ kind: "eraseProvider", providerId: entry.id }]); }) : null}
      </span>
    </li>
    {keyMethod && integration ? <li className={`${nested} py-1 pl-1`}>
      <ProviderKeyForm nested provider={provider} controller={accounts} busy={busy}
        target={{ integrationId: integration.id, methodId: keyMethod.id, label: `${label} ${keyMethod.label}` }} onDone={() => setKeyMethod(null)} />
    </li> : null}
    {open && !erased ? <li className={nested}>
      <ul className="m-0 flex list-none flex-col p-0">
        {config?.custom && apply ? <ProviderSettings entry={entry} draft={draft} busy={busy} apply={apply} /> : null}
        {!lines.length && !apply ? <li className={`${row.text} pl-8 text-fg/muted`}>No models.</li> : null}
        {!lines.length && apply && !integration?.signedIn && !config?.custom
          ? <li className={`${row.text} pl-8 text-fg/muted`}>Connect it to see the models it comes with.</li> : null}
        {shown.map(modelRow)}
        {hidden.length ? <li className="pl-8">
          <Disclosure compactSummary summary={<span className="text-[0.82em] text-fg/muted">{hidden.length} hidden</span>}>
            <ul className="m-0 flex list-none flex-col p-0">{hidden.map(modelRow)}</ul>
          </Disclosure>
        </li> : null}
        {modelApply ? <BlankRow label="Add a model id" onAdd={modelId => { void modelApply([{ kind: "setModel", providerId: entry.id, modelId, name: null }]); }}
          issue={text => {
            const parsed = CustomModelIdSchema.safeParse(text);
            if (!parsed.success) return parsed.error.issues[0]?.message ?? "Use a valid model id.";
            return lines.some(line => line.id === parsed.data) ? "This provider already has that model." : "";
          }} /> : null}
      </ul>
    </li> : null}
  </>;
}

export default function ProviderIntegrationList({ provider, accounts, busy, integrations, models }: {
  provider: string;
  accounts: ProviderAccountController;
  busy: boolean;
  /** Non-primary integrations. */
  integrations: readonly ProviderAccountIntegration[];
  /** The harness's configurable models; absent when it has none. */
  models: ProviderCustomModelsController | null;
}) {
  const noModels = { getSnapshot: () => null, subscribe: () => () => undefined };
  const modelState = useSyncExternalStore(models?.subscribe ?? noModels.subscribe, models?.getSnapshot ?? noModels.getSnapshot,
    models?.getSnapshot ?? noModels.getSnapshot);
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<readonly Draft[]>([]);
  const [openIds, setOpenIds] = useControlState<string[]>(`provider-rows-${provider}`, []);
  const opened = new Set(openIds);
  const snapshot = modelState?.snapshot ?? null;
  const catalogue = modelState?.catalogue ?? [];
  const apply: Apply | null = models && snapshot && !snapshot.blocked ? edits => models.apply(edits) : null;
  const configs = new Map((snapshot?.providers ?? []).map(entry => [entry.id, entry]));
  const modelsOf = (id: string) => catalogue.filter(model => model.id.startsWith(`${id}/`));
  const rows: Row[] = [
    ...integrations.map(integration => ({
      id: integration.id, label: integration.label, integration, config: configs.get(integration.id) ?? null, catalogue: modelsOf(integration.id),
    })),
    ...[...configs.values()].filter(entry => !integrations.some(integration => integration.id === entry.id))
      .map(entry => ({ id: entry.id, label: entry.name ?? entry.id, integration: null, config: entry, catalogue: modelsOf(entry.id) })),
  ];
  const pending = drafts.filter(draft => !rows.some(entry => entry.id === draft.id));
  const draftRows: Row[] = pending.map(draft => ({
    id: draft.id, label: draft.name ?? draft.id, integration: null, catalogue: [],
    config: { id: draft.id, name: draft.name, endpoint: null, sources: [], custom: true, workbench: false, erased: false, models: [] },
  }));
  const updateDraft = (next: Draft) => setDrafts(current => current.map(draft => draft.id === next.id ? next : draft));
  const taken = (id: string) => rows.some(entry => entry.id === id) || pending.some(draft => draft.id === id);
  const needle = query.trim().toLowerCase();
  const yours = (entry: Row) => entry.integration?.signedIn || entry.config ? 0 : 1;
  const visible = [...draftRows, ...rows.filter(entry => !needle || entry.label.toLowerCase().includes(needle) || entry.id.toLowerCase().includes(needle))
    .sort((left, right) => yours(left) - yours(right) || left.label.localeCompare(right.label))];
  const toggle = (id: string) => setOpenIds(opened.has(id) ? openIds.filter(other => other !== id) : [...openIds, id]);
  const register = (draft: Draft) => {
    setDrafts(current => [...current, draft]);
    setOpenIds([...openIds, draft.id]);
    setQuery("");
  };
  const rowBusy = busy || Boolean(modelState?.busy);
  return <div className="mt-1 flex flex-col">
    {snapshot?.blocked ? <p role="alert" className="m-0 px-2 pb-1 text-[0.82em] text-attention">{snapshot.blocked}</p> : null}
    {snapshot?.pending ? <p role="alert" className="m-0 px-2 pb-1 text-[0.82em] text-attention">{snapshot.pending}</p> : null}
    {modelState?.error ? <p role="alert" className="m-0 px-2 pb-1 text-[0.82em] text-danger">{modelState.error}</p> : null}
    <label className={`${row.row} items-center`}>
      <span aria-hidden="true" className={row.marker}><SearchIcon size={14} /></span>
      <input className={`${row.text} bg-transparent outline-none placeholder:text-fg/muted`} aria-label="Search providers"
        placeholder={`Search ${rows.length} providers`} autoComplete="off" spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    <div className="scrollbar-hover-reveal scroll-edge-fade-y max-h-80 overflow-y-auto pr-[calc(1.25rem-0.7rem)]">
      <ul aria-label="Providers" className="m-0 flex list-none flex-col p-0">
        {visible.map(entry => <ProviderRow key={entry.id} entry={entry} draft={pending.find(draft => draft.id === entry.id) ?? null}
          provider={provider} accounts={accounts} busy={rowBusy} apply={apply} open={opened.has(entry.id)}
          onToggle={() => toggle(entry.id)} onDraft={updateDraft} />)}
        {needle && !visible.length ? <li className={`${row.text} pl-8 text-fg/muted`}>No providers match.</li> : null}
      </ul>
    </div>
    {apply ? <BlankRow as="div" label="Add a provider" issue={() => ""}
      onAdd={name => register({ id: providerIdFor(name, taken), name, models: [] })} /> : null}
  </div>;
}
