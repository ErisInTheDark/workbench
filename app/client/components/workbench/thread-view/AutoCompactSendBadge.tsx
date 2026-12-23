/*
 * Exports:
 * - default AutoCompactSendBadge: corner badge on a send button whose next turn compacts context first, amber when the cache expired.
 * - autoCompactSendLabel: suffix a send button's label with why that send compacts context first.
 * - autoCompactSendMenu: the menu choosing to act directly or compact first, the compacting choice last so a bottom sheet
 *   puts it nearest the thumb.
 */
import type { ComponentType } from "react";
import type { ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import { CompactIcon, type IconProps } from "../workbench-icons";
import SendActionBadge from "./SendActionBadge";

const causeLabels: Record<ThreadAutoCompactCause, string> = {
  noCache: "compacts first, cache expired",
  tooMuchContext: "compacts first, context too large",
  providerSwitch: "compacts first, switching provider",
};

export function autoCompactSendLabel(label: string, cause: ThreadAutoCompactCause | null) {
  return cause ? `${label} (${causeLabels[cause]})` : label;
}

/** `label` names the action, such as "Send" or "Resume", and `Icon` draws it; `onSend` receives whether to skip compaction. */
export function autoCompactSendMenu({ cause, Icon, id, label, onSend }: {
  cause: ThreadAutoCompactCause;
  Icon: ComponentType<IconProps>;
  id: string;
  label: string;
  onSend: (skipAutoCompact: boolean) => void;
}): WorkbenchContextMenuDefinition {
  return {
    id,
    label: autoCompactSendLabel(label, cause),
    items: [
      { id: "direct", icon: <Icon size={16} />, label: `${label} directly`, onSelect: () => onSend(true) },
      { id: "compact", icon: <CompactIcon size={16} />, label: `Compact and ${label.toLowerCase()}`, onSelect: () => onSend(false) },
    ],
  };
}

export default function AutoCompactSendBadge({ cause }: { cause: ThreadAutoCompactCause }) {
  return (
    <SendActionBadge tone={cause === "noCache" ? "warning" : "plain"}>
      <CompactIcon size={12} />
    </SendActionBadge>
  );
}
