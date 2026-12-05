/*
 * Exports:
 * - default ThreadReactionPicker: a reaction ask's options as labelled reaction chips; perfect, looks good, try again and absolutely not
 *   join into one pill allowing one pick, the rest combine freely; ctrl/cmd+click sends one reaction at once.
 * - ThreadReactionAnswer: an answered reaction ask's picks as the same chips, read-only, with its note and delivery state.
 */
"use client";

import type { ComponentType, ReactNode } from "react";
import {
  WORKBENCH_REACTION_GROUPS, WorkbenchReactions, type WorkbenchReactionId,
} from "workbench-shared/workbench/thread/thread-reactions";

import IconButton, { iconButtonClassName } from "../../ui/IconButton";
import ThreadMessageTimestamp from "./ThreadMessageTimestamp";
import ThreadQuestionnaireAnswerPairs from "./ThreadQuestionnaireAnswerPairs";
import { ThreadSteerPillDecoration, type ThreadSteerState } from "./ThreadSteerDecoration";
import type { IconProps } from "../SvgIcon";
import { BanIcon, ClockIcon, FaceConfusedIcon, StarIcon, ThumbsDownIcon, ThumbsUpIcon } from "../workbench-icons";

type Tone = "positive" | "negative" | "neutral";

const LOOKS: Record<WorkbenchReactionId, { Icon: ComponentType<IconProps>; tone: Tone }> = {
  perfect: { Icon: StarIcon, tone: "positive" },
  up: { Icon: ThumbsUpIcon, tone: "positive" },
  down: { Icon: ThumbsDownIcon, tone: "negative" },
  never: { Icon: BanIcon, tone: "negative" },
  confused: { Icon: FaceConfusedIcon, tone: "neutral" },
  defer: { Icon: ClockIcon, tone: "neutral" },
};

// Important: IconButton's own idle, hover and pressed colours share this specificity.
const PICKED: Record<Tone, string> = {
  positive: "bg-success/15! text-success! border-success/50!",
  negative: "bg-danger/15! text-danger! border-danger/50!",
  neutral: "bg-fg/10! text-text! border-fg/30!",
};
const HOVER: Record<Tone, string> = {
  positive: "hover:text-success!",
  negative: "hover:text-danger!",
  neutral: "",
};

const CHIP = "w-auto! gap-1.5 px-2.5 text-[0.82em]";

/**
 * An answered reaction ask: bare chips wearing the steer's delivery state as buttons do, or with a note the chips above it in the
 * answer bubble, which wears it instead.
 */
export function ThreadReactionAnswer({ actions, answeredAt, deliveryState = null, note, picked }: {
  actions?: ReactNode;
  answeredAt: number | null;
  deliveryState?: ThreadSteerState;
  note: string;
  picked: readonly WorkbenchReactionId[];
}) {
  if (picked.length && !note) {
    return (
      <>
        <div className="mt-2 flex items-center justify-end gap-2">
          {actions}
          <ReactionAnswerChips deliveryState={deliveryState} picked={picked} />
        </div>
        <ThreadMessageTimestamp align="right" timestampSeconds={answeredAt === null ? null : answeredAt / 1_000} />
      </>
    );
  }
  const labels = picked.map(id => WorkbenchReactions.get(id).label).join(" · ");
  return (
    <ThreadQuestionnaireAnswerPairs
      actions={actions}
      answeredAt={answeredAt}
      deliveryState={deliveryState}
      pairs={[{
        answerMarkdown: [labels, note].filter(Boolean).join("\n\n"), promptText: "",
        answer: (
          <span className="flex flex-col items-end gap-1.5">
            <ReactionAnswerChips picked={picked} />
            {note ? <span className="whitespace-pre-wrap text-[0.98em] leading-[1.55]">{note}</span> : null}
          </span>
        ),
      }]}
    />
  );
}

function ReactionAnswerChips({ deliveryState = null, picked }: { deliveryState?: ThreadSteerState; picked: readonly WorkbenchReactionId[] }) {
  const chosen = WORKBENCH_REACTION_GROUPS.flat().filter(id => picked.includes(id));
  if (!chosen.length) return null;
  return (
    <span className="flex flex-wrap justify-end gap-1.5">
      {chosen.map(id => {
        const { Icon, tone } = LOOKS[id];
        const { label } = WorkbenchReactions.get(id);
        return (
          <span
            className={`
              ${iconButtonClassName({ size: "small", display: "bordered", pendingHalo: deliveryState !== null })} ${PICKED[tone]}
              h-6! w-auto! gap-1 px-2 text-[0.76em]
            `}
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
  onChange(values: string[]): void;
  /** Ctrl/Cmd+click sends just that reaction at once; absent where nothing can be sent. */
  onSend?(reaction: WorkbenchReactionId): void;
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
      <IconButton
        aria-pressed={active}
        className={`
          ${CHIP}
          ${active ? PICKED[tone] : HOVER[tone]}
          ${joined ? `-my-px first:-ml-px last:-mr-px ${active ? "" : "border-transparent!"}` : ""}
        `}
        disabled={disabled}
        display="bordered"
        key={id}
        label={label}
        onClick={event => {
          if (onSend && (event.ctrlKey || event.metaKey)) onSend(id);
          else onChange(WorkbenchReactions.toggle(picked, id));
        }}
        size="small"
        tooltip={null}
      >
        <Icon size={12} />
        <span>{label}</span>
      </IconButton>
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
