/*
 * Exports:
 * - default ThreadQuestionnaireJumpButton: take the reader to where the agent asked a background questionnaire, telling the host it jumped.
 */
"use client";

import IconButton from "../../ui/IconButton";
import { ReturnUpIcon } from "../workbench-icons";
import useThreadJump from "./jump/use-thread-jump";

export default function ThreadQuestionnaireJumpButton({ itemId, onJump }: { itemId: string; onJump?: () => void }) {
  const jump = useThreadJump();
  const travel = () => {
    jump({ itemId, toward: "up" });
    onJump?.();
  };
  return (
    <IconButton display="hover-border" label="Jump to where this was asked" onClick={travel} size="small">
      <ReturnUpIcon size={16} />
    </IconButton>
  );
}
