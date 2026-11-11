<!--
Returned by compaction_start. Costs no prefix tokens: agents only read it when compacting.
Failure patterns it targets: summaries that paraphrase tool output later work depended on, losing exact errors and paths; notes that
restate the narrative instead of recording what the narrative cannot show; narratives cut before the plan being executed.
The compaction tools are deferred, so they are named in plain text and run through mcp_call; tool markup names only preloaded tools.
-->
Compacting. Your next session starts fresh with rebuilt instructions and only this handoff. Run each `compaction_*` tool through <tool id="mcp_call" /> on server `wb`.

- **Narrative**: visible thread history, by default back to your latest brief and the proofs filed before it, at most 5 recall pages. Pass `narrativeFrom` to `compaction_finish` only when that misses something, such as key discussion before the brief or no brief at all; an explicit start reaches back at most 10 pages. Use a record id exactly as <tool id="thread_recall" /> prints it.
- **Tool results**: verbatim outputs later work depends on: exact errors, failing test output, file excerpts, command results you would otherwise rerun. Find item ids with `wb transcript read --thread <this thread>`, `wb transcript search` or `wb transcript show`, then pass them as `results` to `compaction_include`. Include only what you would otherwise need again; there is a total size cap.
- **Notes**: `compaction_note` records what the narrative cannot show: hypotheses and their evidence, ruled-out causes, decisions made in reasoning, half-finished edits, the exact next step. Cite included results by id. Do not restate the narrative.
- **Thread state**: added automatically.

Then run `compaction_finish`. Ending your turn also finishes compaction with whatever you recorded.
