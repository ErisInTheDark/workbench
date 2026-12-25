/*
 * Exports:
 * - default ThreadReactionPicker: a reaction question's options as labelled reaction ChoicePills; perfect, looks good, try again and absolutely not
 *   join into one pill allowing one pick, the rest combine freely; ctrl/cmd+click sends one reaction at once.
 * - ThreadReactionChips: an answered reaction question's picks as the same chips, read-only, wearing its delivery state.
 */
"use client";

import type { ComponentType } from "react";
import {
  WORKBENCH_REACTION_GROUPS, WorkbenchReactions, type WorkbenchReactionId,
} from "workbench-shared/workbench/thread/thread-reactions";

import ChoicePill from "../../ui/ChoicePill";
import { ThreadSteerPillDecoration, type ThreadSteerState } from "./ThreadSteerDecoration";
import type { IconProps } from "../SvgIcon";
import { BanIcon, ClockIcon, FaceConfusedIcon, StarIcon, ThumbsDownIcon, ThumbsUpIcon } from "../workbench-icons";

const LOOKS: Record<WorkbenchReactionId, { Icon: ComponentType<IconProps>; tone: "positive" | "negative" | "neutral" }> = {
  perfect: { Icon: StarIcon, tone: "positive" },
  up: { Icon: ThumbsUpIcon, tone: "positive" },
  down: { Icon: ThumbsDownIcon, tone: "negative" },
  never: { Icon: BanIcon, tone: "negative" },
  confused: { Icon: FaceConfusedIcon, tone: "neutral" },
  defer: { Icon: ClockIcon, tone: "neutral" },
};

/** An answered reaction question's picks, read-only, wearing the steer's delivery state as buttons do. */
export function ThreadReactionChips({ deliveryState = null, picked }: { deliveryState?: ThreadSteerState; picked: readonly WorkbenchReactionId[] }) {
  const chosen = WORKBENCH_REACTION_GROUPS.flat().filter(id => picked.includes(id));
  if (!chosen.length) return null;
  return (
    <span className="flex flex-wrap justify-end gap-1.5">
      {chosen.map(id => {
        const { Icon, tone } = LOOKS[id];
        const { label } = WorkbenchReactions.get(id);
        return (
          <span
            className={ChoicePill.className({ kind: "reaction", pendingHalo: deliveryState !== null, size: "compact", tone }, true)}
            key={id}
          >
            <ThreadSteerPillDecoration state={deliveryState} />
            <Icon size={12} />
            <span>{label}</span>
          </span>
        );
      })}
    </span>
  );
}

export default function ThreadReactionPicker({ disabled = false, onChange, onSend, options, picked }: {
  disabled?: boolean;
  onChange: (values: string[]) => void;
  /** Ctrl/Cmd+click sends just that reaction at once; absent where nothing can be sent. */
  onSend?: (reaction: WorkbenchReactionId) => void;
  /** The question's option labels; unknown labels are left out. */
  options: readonly string[];
  picked: readonly string[];
}) {
  const offered = new Set(options.filter(WorkbenchReactions.is));
  const groups = WORKBENCH_REACTION_GROUPS.map(group => group.filter(id => offered.has(id))).filter(group => group.length);

  const chip = (id: WorkbenchReactionId, joined: boolean) => {
    const { Icon, tone } = LOOKS[id];
    const { label } = WorkbenchReactions.get(id);
    const active = picked.includes(id);
    return (
      <ChoicePill
        aria-label={label}
        aria-pressed={active}
        className={joined ? `-my-px first:-ml-px last:-mr-px ${active ? "" : "border-transparent!"}` : ""}
        disabled={disabled}
        key={id}
        look={{ kind: "reaction", tone }}
        onClick={event => {
          if (onSend && (event.ctrlKey || event.metaKey)) onSend(id);
          else onChange(WorkbenchReactions.toggle(picked, id));
        }}
        selected={active}
      >
        <Icon size={12} />
        <span>{label}</span>
      </ChoicePill>
    );
  };

  return (
    <div aria-label="Reactions" className="@container/reactions flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" role="group">
      {groups.map(group => group.length > 1 ? (
        // A picked segment draws a standalone chip's border over the pill's.
        // Half a chip's 2rem height plus the pill's border, set raw because rounded-* scales by the theme's corner factor:
        // fully round on one line, and on narrow widths two rows of two with corners matching the chips.
        <div
          className={`
            flex items-center [border-radius:calc(1rem_+_1px)] border @max-[26rem]/reactions:(grid grid-cols-2)
            border-[color-mix(in_srgb,var(--text)_10%,transparent)]
          `}
          key={group[0]}
        >
          {group.map(id => chip(id, true))}
        </div>
      ) : chip(group[0]!, false))}
    </div>
  );
}
