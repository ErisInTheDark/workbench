<!--
The handoff Workbench builds without the agent when a thread compacts on a cold provider cache. It opens the fresh session, inside the
recovery turn or, when that turn could not start, on the next admission; so it must not name compaction_finish, which only the recovery
turn can run. Nothing the agent wrote carries over, so it owns where exact tool output lives; the recovery point and the rereads stay
with the compaction checklist and the agent's process.
Slots: {narrative}, {state}; Workbench wraps each in a named `wb:handoff-section`.
-->
Your context was lost: the provider's cache no longer held your previous session, so you run on a fresh session with rebuilt instructions. Only the narrative (visible thread history) and current thread state carried over. Tool calls, such as exact results, errors, file excerpts and half-finished edits, exist only in the transcript: list them with <tool id="transcript_read" args='{"kinds":["tool"]}' />, following each printed older cursor back to your recovery point, and expand or find them with <tool id="transcript_show" /> and <tool id="transcript_search" />. Before editing, file the compaction checklist.

{narrative}

{state}
