<!--
The handoff Workbench builds without the agent when a thread compacts on a cold provider cache. It opens the fresh session, inside the
recovery turn or, when that turn could not start, on the next admission. Nothing the agent wrote carries over, so it points at
`wb transcript` for exact tool output. Slots: {narrative}, {state}.
The compaction checklist still gates edits, so the agent rereads process documents before acting on stale memory of them.
-->
Your context was lost: the provider's cache no longer held your previous session, so you run on a fresh session with rebuilt instructions. Only the narrative and thread state below carried over. The narrative is visible thread history, oldest first; thread state is current. Recover anything else you need, such as exact tool results, errors, file excerpts and half-finished edits, by walking backwards through this thread with `wb transcript` (`read`, `search`, `show`). Older records may be completed, rejected or superseded: follow chronology and the newest instruction. Before editing, file the compaction checklist, rereading every process document.

## Narrative
{narrative}

## Thread state
{state}
