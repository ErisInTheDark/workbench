/*
 * Exports:
 * - ProviderModelLine: one settings row's configured and reported model facts.
 * - default ProviderModelRow: edit a model's name and context limit, or hide, restore or remove it; hovering the row names
 *   where the model came from.
 */
"use client";

import { useId, useRef, useState } from "react";
import {
  CustomModelContextWindowSchema, type ProviderCustomModelEdit,
} from "workbench-shared/workbench/provider/provider-custom-models";
import IconButton from "../ui/IconButton";
import StateTooltip from "../ui/StateTooltip";
import { tooltip } from "../ui/tooltip-attributes";
import LiveTextField, { liveRowClassNames as row } from "./LiveTextField";
import WorkbenchTextField from "./WorkbenchTextField";
import { EyeOffIcon, FileImportIcon, SquarePenIcon, Undo2Icon, XIcon } from "./workbench-icons";

export interface ProviderModelLine {
  id: string;
  name: string | null;
  yours: boolean;
  workbench: boolean;
  hidden: boolean;
  reportedContextWindow: number | null;
  contextWindowOverrideTokens?: number | null;
}

const digitsIn = (text: string) => text.replace(/[^0-9]/gu, "");

function groupDigits(digits: string) {
  const first = (digits.length % 3) || 3;
  return [digits.slice(0, first), ...(digits.slice(first).match(/[0-9]{3}/gu) ?? [])].join(",");
}

function caretAfterDigits(text: string, count: number) {
  if (count === 0) return 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "," && --count === 0) return i + 1;
  }
  return text.length;
}

function ContextWindowField({ model, reported, override, onSave }: {
  model: string;
  reported: number | null;
  override: number | null;
  onSave: (tokens: number | null) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const reverting = useRef(false);
  const tokens = draft ? Number(draft) : null;
  const invalid = tokens !== null && !CustomModelContextWindowSchema.safeParse(tokens).success;
  return <div className="flex flex-col items-start gap-0.5">
    <label className="flex flex-wrap items-center gap-x-1.5 text-[0.78em] text-fg/muted" htmlFor={id}>
      Max context
      <WorkbenchTextField
        id={id}
        aria-label={`${model} max context window in tokens`}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        autoComplete="off"
        inputMode="numeric"
        spellCheck={false}
        variant="dotted"
        className="w-24 text-[1em] tabular-nums @max-[18rem]/model-row:w-20"
        placeholder={reported === null ? "Auto" : `${groupDigits(String(reported))} (auto)`}
        value={groupDigits(draft ?? (override === null ? "" : String(override)))}
        onChange={event => {
          const input = event.currentTarget;
          const { value, selectionStart, selectionEnd, selectionDirection } = input;
          const digits = digitsIn(value);
          const grouped = groupDigits(digits);
          if (grouped !== value) {
            input.value = grouped;
            input.setSelectionRange(
              caretAfterDigits(grouped, digitsIn(value.slice(0, selectionStart ?? value.length)).length),
              caretAfterDigits(grouped, digitsIn(value.slice(0, selectionEnd ?? value.length)).length),
              selectionDirection ?? "none",
            );
          }
          setDraft(digits);
        }}
        onBlur={() => {
          if (reverting.current) {
            reverting.current = false;
            return;
          }
          if (draft === null || invalid) return;
          setDraft(null);
          if (tokens !== override) onSave(tokens);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            reverting.current = true;
            setDraft(null);
            event.currentTarget.blur();
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (!invalid) event.currentTarget.blur();
          } else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            const input = event.currentTarget;
            const caret = input.selectionStart;
            if (caret === null || caret !== input.selectionEnd) return;
            if (event.key === "Backspace" && input.value[caret - 1] === ",") input.setSelectionRange(caret - 2, caret);
            if (event.key === "Delete" && input.value[caret] === ",") input.setSelectionRange(caret, caret + 2);
          }
        }}
      />
      <span>tokens</span>
    </label>
    {invalid ? <span id={`${id}-error`} className="text-[0.78em] text-danger" role="alert">
      {tokens === 0 ? "Enter at least 1 token." : "That number is too large."}
    </span> : null}
  </div>;
}

export default function ProviderModelRow({ providerId, line, busy, apply }: {
  providerId: string;
  line: ProviderModelLine;
  busy: boolean;
  apply: ((edits: ProviderCustomModelEdit[]) => Promise<boolean>) | null;
}) {
  const ref = { providerId, modelId: line.id };
  const edit = (change: ProviderCustomModelEdit) => { void apply?.([change]); };
  // The live catalogue already includes Workbench additions, so it cannot distinguish them from built-in models.
  const own = line.workbench && !line.yours;
  const origin = line.yours ? { label: "From your opencode.json", icon: <FileImportIcon size={14} /> }
    : own ? { label: "Added in Workbench", icon: <SquarePenIcon size={14} /> } : null;
  const contextWindow = apply && !line.hidden && line.contextWindowOverrideTokens !== undefined
    ? <ContextWindowField model={line.id} reported={line.reportedContextWindow} override={line.contextWindowOverrideTokens}
      onSave={tokens => edit({ kind: "setModelContextWindow", ...ref, tokens })} />
    : null;
  const hasOverride = line.contextWindowOverrideTokens != null;
  return <li className="@container/model-row rounded-[0.6rem] hover:bg-fg/4 focus-within:bg-fg/5"
    {...tooltip(origin ? <StateTooltip states={[origin]} /> : null, { placement: "top-start" })}>
    <div className={`${row.row} ${contextWindow ? "@max-[30rem]/model-row:flex-wrap" : ""}`}>
      <span className={row.marker}>
        {origin ? <span aria-label={origin.label} role="img">{origin.icon}</span> : null}
      </span>
      {apply && !line.hidden
        ? <span className="min-w-[4ch] max-w-[60%] shrink">
          <LiveTextField fit className={row.dotted} ariaLabel={`${line.id} name`} placeholder={line.id} value={line.name ?? ""}
            spellCheck={false} onSave={text => edit(text || hasOverride || own
              ? { kind: "setModel", ...ref, name: text || null }
              : { kind: "resetModel", ...ref })} />
        </span>
        : <span className={`${row.text} flex-none truncate ${line.hidden ? "text-fg/muted line-through" : ""}`}>{line.name ?? line.id}</span>}
      <span className={`
        min-w-0 flex-1 truncate py-1 pl-2 font-mono text-[0.8em] leading-[1.72] text-fg/muted
        ${line.hidden ? "line-through" : ""}
      `}>{line.id}</span>
      {contextWindow ? <div className="@max-[30rem]/model-row:(order-last w-full pb-1 pl-8)">{contextWindow}</div> : null}
      {!apply ? null : line.hidden
        ? <IconButton size="small" display="hover-border" label={`Restore ${line.id}`} disabled={busy} onClick={() => edit({ kind: "resetModel", ...ref })}>
          <Undo2Icon size={16} />
        </IconButton>
        : <span className={`flex shrink-0 items-center ${row.reveal}`}>
          {line.workbench && line.yours ? <IconButton size="small" display="hover-border"
            label={`${hasOverride ? "Reset Workbench changes to" : "Undo rename of"} ${line.id}`} disabled={busy}
            onClick={() => edit({ kind: "resetModel", ...ref })}><Undo2Icon size={16} /></IconButton> : null}
          {own
            ? <IconButton size="small" display="hover-border" tone="danger" label={`Remove ${line.id}`} disabled={busy}
              onClick={() => edit({ kind: "resetModel", ...ref })}><XIcon size={16} /></IconButton>
            : <IconButton size="small" display="hover-border" label={`Hide ${line.id}`} disabled={busy}
              onClick={() => edit({ kind: "eraseModel", ...ref })}><EyeOffIcon size={16} /></IconButton>}
        </span>}
    </div>
  </li>;
}
