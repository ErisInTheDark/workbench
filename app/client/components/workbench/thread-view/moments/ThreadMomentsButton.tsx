/*
 * Exports:
 * - default ThreadMomentsButton: the shell-header button that opens a thread's moment list where there is no rail.
 */
"use client";

import { useCallback, useState } from "react";

import IconButton from "../../../ui/IconButton";
import WorkbenchPopover from "../../WorkbenchPopover";
import { TextAlignJustifyIcon } from "../../workbench-icons";
import useThreadJump from "../jump/use-thread-jump";
import { useThreadScrollViewportContext } from "../thread-scroll-viewport-context";
import ThreadMomentList from "./ThreadMomentList";
import { useThreadMoments } from "./ThreadMomentsContext";
import { threadMomentToward } from "./thread-moments";
import useNearbyThreadMoments from "./use-nearby-thread-moments";

export default function ThreadMomentsButton({ className = "" }: {
  /** Shows or hides the button by viewport size. */
  className?: string;
}) {
  const moments = useThreadMoments();
  const viewport = useThreadScrollViewportContext();
  const jump = useThreadJump();
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  // The reader's place matters only to an open list, and is read afresh each time one opens.
  const getViewport = useCallback(() => open ? viewport.getViewport() : null, [open, viewport]);
  const nearbyIds = useNearbyThreadMoments(moments, getViewport, viewport.onReaderMoved);
  const close = useCallback(() => setOpen(false), []);
  return <>
    <IconButton
      ref={setButton}
      label="Thread moments"
      display="hover-border"
      className={className}
      aria-expanded={open}
      disabled={!moments.length}
      onClick={() => setOpen(current => !current)}
    >
      <TextAlignJustifyIcon size={20} />
    </IconButton>
    {open && button ? (
      <WorkbenchPopover anchor={button} label="Thread moments" onClose={close} width={320} height={420}>
        <div className="row-span-2 flex min-h-0 min-w-0 flex-col p-1.5">
          <ThreadMomentList
            className="flex-1"
            moments={moments}
            nearbyIds={nearbyIds}
            onSelect={(moment) => {
              setOpen(false);
              jump({ itemId: moment.itemId, toward: threadMomentToward(moments, nearbyIds, moment) });
            }}
          />
        </div>
      </WorkbenchPopover>
    ) : null}
  </>;
}
