/*
 * Exports:
 * - default ProviderSignInPanel: a provider row's body: the pending sign-in link, code, provider guidance and paste box, the primary key form, and its
 *   folded list of sub-providers with their accounts and models.
 */
"use client";

import { useState } from "react";
import type { ProviderAccountIntegration, ProviderSignInAttempt } from "workbench-shared/workbench/provider/provider-account-sign-in";
import type ProviderAccountController from "../../workbench/ProviderAccountController";
import type ProviderCustomModelsController from "../../workbench/ProviderCustomModelsController";
import Disclosure from "../ui/Disclosure";
import PrimaryButton from "../ui/PrimaryButton";
import ProviderIntegrationList from "./ProviderIntegrationList";
import ProviderKeyForm, { type ProviderKeyTarget } from "./ProviderKeyForm";
import { IconLabel } from "./settings-row-labels";
import WorkbenchCopyButton from "./WorkbenchCopyButton";
import WorkbenchTextField from "./WorkbenchTextField";
import { tooltip } from "../ui/tooltip-attributes";
import { CircleQuestionMarkIcon, ExternalLinkIcon } from "./workbench-icons";

type Props = { provider: string; controller: ProviderAccountController; busy: boolean };

const section = "mt-2.5 flex flex-col gap-2 border-t border-fg/8 pt-2.5 text-[0.82em]";
const linkClassName = "inline-flex items-center rounded-full bg-fg/6 px-3 py-1.5 text-[0.76rem] text-text hover:bg-fg/10";

function PendingAttempt({ provider, controller, busy, attempt }: Props & { attempt: ProviderSignInAttempt }) {
  const [code, setCode] = useState("");
  return <div className={section}>
    <p className="m-0 text-fg/muted">
      {attempt.userCode ? "Open the sign-in page on any device and enter this code." : "Open the sign-in page on any device."}
      {" "}This row updates once you finish.
    </p>
    <div className="flex flex-wrap items-center gap-2">
      <a className={linkClassName} href={attempt.url} target="_blank" rel="noreferrer">
        <IconLabel icon={<ExternalLinkIcon size={14} />}>Open sign-in page</IconLabel>
      </a>
      {attempt.instructions ? <span role="img" aria-label={attempt.instructions} className="inline-flex text-fg/muted hover:text-text"
        {...tooltip(<span className="whitespace-pre-wrap">{attempt.instructions}</span>)}>
        <CircleQuestionMarkIcon size={16} />
      </span> : null}
      {attempt.userCode ? <span className="inline-flex items-center gap-1">
        <code className="rounded-md bg-fg/6 px-2 py-1 font-mono text-[0.95em] tracking-wider text-text">{attempt.userCode}</code>
        <WorkbenchCopyButton text={attempt.userCode} label="Copy sign-in code" />
      </span> : null}
      <PrimaryButton shape="compact" disabled={busy} onClick={() => { void controller.cancel(provider, attempt.id); }}>Cancel</PrimaryButton>
    </div>
    {attempt.acceptsCode ? <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
      event.preventDefault();
      void controller.submitCode(provider, attempt.id, code.trim()).then(sent => { if (sent) setCode(""); });
    }}>
      <WorkbenchTextField variant="dotted" className="min-w-0 flex-1 font-mono" aria-label="Sign-in code"
        placeholder="Paste the code if the page shows one" autoComplete="off" spellCheck={false} disabled={busy}
        value={code} onChange={event => setCode(event.target.value)} />
      <PrimaryButton type="submit" shape="compact" disabled={busy || !code.trim()}>Submit</PrimaryButton>
    </form> : null}
  </div>;
}

export default function ProviderSignInPanel({ provider, controller, busy, attempt, integrations, models, keyTarget, onKeyDone }: Props & {
  attempt: ProviderSignInAttempt | null;
  /** Non-primary integrations; listed only when the provider has some. */
  integrations: ProviderAccountIntegration[];
  /** The provider's configurable models; absent when it has none. */
  models: ProviderCustomModelsController | null;
  /** The primary integration's key form, opened from the row menu. */
  keyTarget: ProviderKeyTarget | null;
  onKeyDone: () => void;
}) {
  const props = { provider, controller, busy };
  const connected = integrations.filter(integration => integration.signedIn).length;
  return <>
    {attempt?.state === "pending" ? <PendingAttempt {...props} attempt={attempt} /> : null}
    {keyTarget ? <ProviderKeyForm {...props} target={keyTarget} onDone={onKeyDone} /> : null}
    {integrations.length || models ? <Disclosure className="mt-2.5 border-t border-fg/8 pt-2" compactSummary stateId={`provider-integrations-${provider}`}
      summary={<span className="text-[0.8rem]">Providers{connected ? <span className="text-fg/muted"> · {connected} connected</span> : null}</span>}>
      <ProviderIntegrationList provider={provider} accounts={controller} busy={busy} integrations={integrations} models={models} />
    </Disclosure> : null}
  </>;
}
