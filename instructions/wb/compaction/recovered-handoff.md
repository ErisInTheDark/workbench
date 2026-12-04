<!--
The handoff Workbench builds without the agent when a thread compacts on a cold provider cache. It opens the fresh session, inside the
recovery turn or, when that turn could not start, on the next admission; so it must not name compaction_finish, which only the recovery
turn can run. Nothing the agent wrote carries over, so it points at the transcript tools for exact tool output.
Slots: {narrative}, {state}; Workbench wraps each in a named `wb:handoff-section`.
The compaction checklist still gates edits, so the agent rereads process documents before acting on stale memory of them.
-->
Your context was lost: the provider's cache no longer held your previous session, so you run on a fresh session with rebuilt instructions. Only the narrative and thread state below carried over. The narrative is visible thread history, oldest first; thread state is current. If the narrative misses the newest user request's full discussion or the last approved plan, continue it backwards with <tool id="thread_recall" />. Recover tool calls, such as exact results, errors, file excerpts and half-finished edits, by walking backwards with <tool id="transcript_read" />, <tool id="transcript_search" /> and <tool id="transcript_show" />. Older records may be completed, rejected or superseded: follow chronology and the newest instruction. Before editing, file the compaction checklist, rereading the process documents your next step needs.

{narrative}

{state}
