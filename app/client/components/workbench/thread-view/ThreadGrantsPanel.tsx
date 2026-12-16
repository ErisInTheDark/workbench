/*
 * Exports:
 * - default ThreadGrantsPanel: the standing permissions this thread still holds from the user's Always answers, each revocable, with a
 *   hold-to-confirm revoke for all of them.
 */
"use client";

import { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import { KeyRoundOffIcon } from "../workbench-icons";
import ThreadRevocableList from "./ThreadRevocableList";

export default function ThreadGrantsPanel({ grants, onRevoke }: {
  grants: readonly ThreadGrant[];
  onRevoke(grant: ThreadGrant): Promise<void>;
}) {
  return <ThreadRevocableList
    dataAttribute="thread-grants"
    failure="The grant could not be revoked."
    heading="Allowed without asking you"
    icon={size => <KeyRoundOffIcon size={size} />}
    items={grants.filter(grant => grant.revokedAt === null)}
    label="Thread grants"
    onRevoke={onRevoke}
    render={grant => <span className="block truncate px-2 text-[0.84em]">{ThreadGrant.label(grant.subject)}</span>}
    revokeLabel="Revoke grant"
  />;
}
