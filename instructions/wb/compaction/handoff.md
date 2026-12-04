<!--
The hidden opening of a fresh session after compaction. Slots: {narrative}, {results}, {notes}, {state}; Workbench wraps each in a
named `wb:handoff-section`, so sections need no headings here and notes may use any headings of their own. Empty sections read (none).
The compaction checklist still gates edits, so the agent rereads process documents before acting on stale memory of them. "Every
process document" made agents unlist documents to dodge rereads, losing their backups; the reread follows what the next step needs.
-->
Your context was compacted. You run on a fresh session with rebuilt instructions; this handoff is everything carried over. The narrative is visible thread history, oldest first; tool results are verbatim with their transcript item ids; notes are your own from before compaction, so verify anything critical with <tool id="transcript_search" /> or <tool id="transcript_show" /> before relying on it; thread state is current. Older records may be completed, rejected or superseded: follow chronology and the newest instruction. Before editing, file the compaction checklist, rereading the process documents your next step needs.

{narrative}

{results}

{notes}

{state}
