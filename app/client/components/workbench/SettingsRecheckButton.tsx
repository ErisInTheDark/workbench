/*
 * Exports:
 * - default SettingsRecheckButton: a settings row's refresh button, spinning while its check runs.
 */
"use client";

import IconButton from "../ui/IconButton";
import { RefreshCwIcon } from "./workbench-icons";

export default function SettingsRecheckButton({ subject, checking, disabled = false, onClick }: {
  /** What gets rechecked, completing "Recheck …" and "Checking …". */
  subject: string;
  checking: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return <IconButton display="hover-border" size="small" label={checking ? `Checking ${subject}` : `Recheck ${subject}`}
    disabled={checking || disabled} aria-busy={checking} onClick={onClick}>
    <RefreshCwIcon className={`size-4 ${checking ? "animate-spin motion-reduce:animate-none" : ""}`} />
  </IconButton>;
}
