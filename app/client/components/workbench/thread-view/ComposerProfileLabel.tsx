/*
 * Exports:
 * - default ComposerProfileLabel: a profile's display label with its fast marker drawn as the fast icon.
 */
"use client";

import { ZapIcon } from "../workbench-icons";
import type { ComposerProfileDisplayParts } from "./composer-profile-label";

export default function ComposerProfileLabel ({ className, label }: { className?: string; label: ComposerProfileDisplayParts }) {
  return (
    <span className={`inline-flex min-w-0 items-center gap-1 ${className ?? ""}`}>
      <span className="min-w-0 truncate">{label.text}</span>
      {label.fast ? <><ZapIcon aria-hidden className="shrink-0" size={12} /><span className="sr-only">fast</span></> : null}
    </span>
  );
}
