<!--
The hidden opening of a fresh session after compaction. Slots: {narrative}, {results}, {notes}, {state}; Workbench wraps each in a
named `wb:handoff-section`, so sections need no headings here and notes may use any headings of their own. Empty sections read (none).
It says only what this handoff carried over and how far to trust each part. How to recover is owned elsewhere: the compaction
checklist (which gates edits) asks for the recovery point the agent's process defines, and the process owns that point.
-->
Your context was compacted. You run on a fresh session with rebuilt instructions; this handoff is everything carried over. The narrative is visible thread history; tool results are verbatim with their transcript item ids; notes are your earlier hypotheses, so verify critical ones with <tool id="transcript_search" /> or <tool id="transcript_show" />; thread state is current. Before editing, file the compaction checklist.

{narrative}

{results}

{notes}

{state}
