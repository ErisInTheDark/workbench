/*
 * Exports:
 * - ProviderKeyTarget: the integration and key method a key form connects.
 * - default ProviderKeyForm: paste and save one integration's API key.
 */
"use client";

import { useState } from "react";
import type ProviderAccountController from "../../workbench/ProviderAccountController";
import PrimaryButton from "../ui/PrimaryButton";
import WorkbenchTextField from "./WorkbenchTextField";

export interface ProviderKeyTarget { integrationId: string; methodId: string; label: string }

export default function ProviderKeyForm({ provider, controller, busy, target, onDone, nested = false }: {
  provider: string;
  controller: ProviderAccountController;
  busy: boolean;
  target: ProviderKeyTarget;
  onDone: () => void;
  /** Inside a list row's body, which brings its own spacing and type size. */
  nested?: boolean;
}) {
  const [key, setKey] = useState("");
  return <form className={`
    flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center
    ${nested ? "" : "mt-2.5 border-t border-fg/8 pt-2.5 text-[0.82em]"}
  `} onSubmit={event => {
    event.preventDefault();
    void controller.start(provider, target.integrationId, target.methodId, key.trim()).then(saved => { if (saved) onDone(); });
  }}>
    <WorkbenchTextField variant="dotted" type="password" className="min-w-0 flex-1 font-mono" aria-label={target.label}
      placeholder={target.label} autoComplete="off" spellCheck={false} disabled={busy} value={key} onChange={event => setKey(event.target.value)} />
    <span className="flex items-center gap-2">
      <PrimaryButton type="submit" shape="compact" disabled={busy || !key.trim()}>Save</PrimaryButton>
      <PrimaryButton shape="compact" disabled={busy} onClick={onDone}>Cancel</PrimaryButton>
    </span>
  </form>;
}
