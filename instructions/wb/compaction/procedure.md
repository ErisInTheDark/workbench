<!--
Returned by compaction_start, together with full specs of the tools it names (revealed once per context). Costs no prefix tokens:
agents only read it when compacting.
Failure patterns it targets: summaries that paraphrase tool output later work depended on, losing exact errors and paths; notes that
restate the narrative instead of recording what the narrative cannot show; narratives cut before the plan being executed; agents that
never include results because finding their ids looked optional or took guessing.
Transcript tools read the caller's own thread by default, so no thread id is needed here.
Slot {narrative.start}: the default narrative's first record, why it starts there, and recall commands listing records after and
before it. Agents never saw what "latest brief" resolved to, so never moved it; naming the exact start beside how to move it fixes
that. Threads keeping thorough notes and process documents should shrink the narrative to almost nothing instead of copying
history those already hold. Finishing without narrativeFrom keeps this named start even if a brief is posted meanwhile.
-->
Compacting. Your next session starts fresh with rebuilt instructions and only this handoff. Do only this until it finishes: long waits are refused, tools stop after 5 s (shell up to 30 s via `timeout_ms`), and messages to you wait until compaction ends.

- **Narrative**: visible thread history, oldest first.
  - Starts at: {narrative.start}
  - To change: pass any record id as `narrativeFrom` to <tool id="compaction_finish" />, exactly as <tool id="thread_recall" /> prints it. Later shrinks it when your notes and process documents already hold the context, even to just the newest user request; earlier reaches discussion it misses. Default reaches back at most 5 recall pages, an explicit start 10.
- **Tool results**: include every verbatim output your next step depends on: exact errors, failing test output, file excerpts, command results you would otherwise rerun. List your tool items with <tool id="transcript_read" args='{"kinds":["tool"]}' />, or find one with <tool id="transcript_search" />, then pass their item ids to <tool id="compaction_include" />. There is a total size cap.
- **Notes**: <tool id="compaction_note" /> records what the narrative cannot show: hypotheses and their evidence, ruled-out causes, decisions made in reasoning, half-finished edits, the exact next step. Cite included results by id. Do not restate the narrative.
- **Thread state**: added automatically.

Then run <tool id="compaction_finish" />. Ending your turn also finishes compaction with whatever you recorded.
