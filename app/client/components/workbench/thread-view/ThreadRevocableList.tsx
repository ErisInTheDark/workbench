/*
 * Exports:
 * - default ThreadRevocableList: a status-row panel of standing permissions a thread holds, each revocable, with a hold-to-confirm
 *   revoke for all of them; network access and thread grants share it.
 */
"use client";

import { useState, type ReactNode } from "react";
import { HOLD_CONFIRM_MS } from "../../ui/hold-confirm-mode";
import IconButton from "../../ui/IconButton";
import PrimaryButton from "../../ui/PrimaryButton";


export default function ThreadRevocableList<Item extends { id: string }>({
  dataAttribute, failure, heading, icon, items, label, onRevoke, render, revokeLabel,
}: {
  /** Marks the panel for tests and styling, as `data-<name>="true"`. */
  dataAttribute: string;
  /** Shown when a revoke fails without its own message. */
  failure: string;
  heading: ReactNode;
  icon: (size: 14 | 16) => ReactNode;
  items: readonly Item[];
  /** The list's accessible name. */
  label: string;
  onRevoke: (item: Item) => Promise<void>;
  render: (item: Item) => ReactNode;
  revokeLabel: string;
}) {
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  if (!items.length) return null;
  const revoke = async (selected: readonly Item[]) => {
    const ids = selected.map(item => item.id);
    setRevoking(current => new Set([...current, ...ids]));
    setError("");
    try {
      for (const item of selected) await onRevoke(item);
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : failure);
    } finally {
      setRevoking(current => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  };
  return <div className="space-y-1 px-2 py-2" {...{ [`data-${dataAttribute}`]: "true" }}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2">
      <p className="m-0 min-w-0 text-[0.72em] text-fg/muted">{heading}</p>
      {items.length > 1 ? (
        <PrimaryButton
          disabled={revoking.size > 0}
          holdToConfirmMs={HOLD_CONFIRM_MS.quick}
          onClick={() => void revoke(items)}
          shape="compact"
        >
          <span className="mr-1.5 inline-flex">{icon(14)}</span>Revoke all
        </PrimaryButton>
      ) : null}
    </div>
    <ul aria-label={label} className="m-0 list-none space-y-0.5 p-0">
      {items.map(item => {
        const pending = revoking.has(item.id);
        return <li className={`flex min-w-0 items-center gap-1 ${pending ? "opacity-60" : ""}`} key={item.id}>
          <div className="min-w-0 flex-1">{render(item)}</div>
          <IconButton
            disabled={pending}
            display="hover-border"
            label={revokeLabel}
            onClick={() => void revoke([item])}
            pendingHalo={pending}
            size="small"
          >
            {icon(16)}
          </IconButton>
        </li>;
      })}
    </ul>
    {error ? <p className="m-0 px-2 text-[0.74em] text-danger" role="alert">{error}</p> : null}
  </div>;
}
