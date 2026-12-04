/*
 * Exports:
 * - default ThreadQuestionnaireJumpButton: take the reader to where the agent asked a background questionnaire.
 */
"use client";

import IconButton from "../../ui/IconButton";
import { CornerLeftUpIcon } from "../workbench-icons";
import useThreadJump from "./jump/use-thread-jump";

export default function ThreadQuestionnaireJumpButton({ itemId }: { itemId: string }) {
  const jump = useThreadJump();
  return (
    <IconButton display="hover-border" label="Jump to where this was asked" onClick={() => jump({ itemId, toward: "up" })} size="small">
      <CornerLeftUpIcon size={16} />
    </IconButton>
  );
}
