/*
 * Exports:
 * - default ThreadTitleCommandItem: one standalone managed-thread title update, led by the name the agent took in the same call,
 *   or the agent naming itself, as a step line; a failure opens on its reason.
 * - readThreadStateName: the agent name a thread_state result reports, if any.
 */
import type { ThreadCommandExecutionOutcome } from "../../../workbench/thread/thread-command-matchers";
import { BotIcon, TitleCommandIcon } from "../workbench-icons";
import { ThreadAgentNamedTitle } from "./ThreadAgentName";
import ThreadStepRow from "./ThreadStepRow";
import { isFailedStep, stepLabel, stepLabels } from "./thread-step";

const LABELS = stepLabels("Setting task:", "Task:", "Failed to set task:", { declined: "Declined task update:" });
const NAME_LABELS = stepLabels("Picking a name", "Named", "Failed to pick a name", { declined: "Declined naming" });

/** thread_state reports the agent's name on its own `Name: <name>.` line. */
export function readThreadStateName(output: string | null | undefined) {
  return output?.match(/^Name: (.+)\.$/mu)?.[1] ?? null;
}

export default function ThreadTitleCommandItem({
  failureText,
  naming = false,
  outcome,
  title,
}: {
  failureText?: string | null;
  /** The call offered names; its output reports the one it took. */
  naming?: boolean;
  outcome: ThreadCommandExecutionOutcome;
  title: string | null;
}) {
  const failed = isFailedStep(outcome);
  const detail = failed ? failureText?.trim() : "";
  const name = naming && !failed ? readThreadStateName(failureText) : null;
  return (
    <div data-role="thread-title-command">
      <ThreadStepRow
        defaultOpen={Boolean(detail)}
        icon={title ? <TitleCommandIcon size={16} /> : <BotIcon size={16} />}
        iconClassName={failed ? "text-danger" : undefined}
        label={stepLabel(title ? LABELS : NAME_LABELS, outcome)}
        progress={{ state: outcome }}
        subject={title && name ? <ThreadAgentNamedTitle name={name} title={title} /> : title ?? name ?? undefined}
      >
        {detail ? <p className="m-0 text-[0.86em] leading-[1.5] text-danger">{detail}</p> : null}
      </ThreadStepRow>
    </div>
  );
}
