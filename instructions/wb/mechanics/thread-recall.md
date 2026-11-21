<docs tools="thread_recall">
## Workbench Thread Recall

- Default <tool id="thread_recall" /> returns newest bounded page of chronological narrative history. 
- `--kind <kind>` filters (repeatable) suit targeted lookups only; emitted HTML tag names match available kinds: `user-message`, `user-steer`, `questionnaire`, `commentary`, `final-answer`, `agent-message`, `plan`, and `proof-of-work`. 
- Pages walk backward from present; oversized records split at stable newline-preferred boundaries. When older narrative exists, output provides exact filtered `--before <ref>` command for previous non-overlapping page. `--after <ref>` walks forward; `--around <ref>` shows a record with its neighbours.
<!--
Agents chasing why old code exists guessed through transcript tools, short ids and search, which cannot see expired turns.
The tools now lead the way, so this names only the entry points: commit, then git_thread, then a turn recall.
-->
- Why old code exists: `git log -S <text>` finds its commit; <tool id="git_thread" /> names thread and proposing turn; recall that `turn`. Naming a turn recovers it when retention expired it, and its page links adjacent turns. Page; search skips expired turns
<docs tools="thread_recall_search">
- <tool id="thread_recall_search" />: targeted lookup across all thread history. Words match in any order, `"quoted phrases"` exactly, `-word` excludes. Each hit prints its exact `--around` command
</docs>

<docs tools="thread_recall thread_recall_search">
Recall includes only user-visible narrative: user messages, steers, questionnaire responses, assistant commentary and final answers, phase-less assistant messages, plans, and proof of work outside hidden checklists. 
Recall does NOT include: reasoning, raw commands, tool output, Browse data, hooks, or compaction markers. DO NOT USE THREAD RECALL TO LOOK FOR TOOL CALLS, TOOL OUTPUT OR WORKBENCH DATA IN ANOTHER THREAD; use <tool id="transcript_search" /> or <tool id="transcript_read" />.
</docs>

### CRITICAL: RECOVER CONTEXT AFTER COMPACTION
<!--
Workbench compacts by handing the thread to a fresh session whose first input is a handoff: visible narrative back to the agent's
chosen point (by default the latest brief and its proofs), verbatim tool results, the agent's own notes and current thread state.
The narrative replaces the old forced first recall, so the rules here target what the handoff cannot settle:
- The narrative is capped, so key discussion can predate it; the stop point below is the same checkable condition the old forced
  walk used, and "Older:" lines give the exact cursor to continue.
- Agents treated a keyword `thread_recall_search` or a `--kind`-filtered page as "the recall", losing their own plans and
  commentary. Hence "unfiltered walk" and "supplement, never replace".
- Agents resumed a plan without knowing why they chose it. Filings land before the plan they justify, so the stop point names them.
- User shorthand "thread recall" got the same shortcuts, so it maps to the same walk.
Edits and checklist-gated modes stay locked after a completed compaction until the compaction checklist is filed, so process documents
are reread before stale memory of them drives an edit. Messaging stays ungated, so the rules below still guard handoff-driven replies.
-->
- The compaction handoff's narrative is visible history, oldest first; tool results are verbatim; notes are your earlier hypotheses, not facts
- If the narrative does not reach the newest user request's full discussion, last approved plan (if any), the proof of work filed before it, and every later addendum, continue with an unfiltered <tool id="thread_recall" /> walk from its "Older:" cursor: no `--kind` filters, one page at a time with each emitted exact `--before` cursor, never guessed or parallel. Recall search and filtered pages may supplement it, never replace it
- User asks for "thread recall": do this same walk from now
- Reconcile the handoff and recalled narrative with newer live user messages, active workflow mode, explicit approvals, and current workspace. Classify recovered material as active, completed, superseded or rejected, historical background, or uncertain. Follow chronology and **Newest Instruction Wins**; do not revive old work merely because it appears in the recovered context. If relevance or approval is uncertain, inspect or ask instead of guessing.
- Read all required process documents: those <tool id="thread_state" /> lists, and any recall or your assignment names. Start with ones that appear like indices, "home" documents, or "process" documents, then fan out to what's actually required past that by using process rules and indices. Files marked as process documents are backed up on mode switches, so it's useful for them to be marked even if they won't always be reread post-compaction.

Before editing or entering a checklist-gated mode after compaction, apply this **Gotcha Checklist**:
<proof-of-work id="compaction">
- [ ] **Recovered narrative [compaction.narrative]:** Name the newest user request, last approved plan, its proof of work, later addenda, and where the handoff narrative or your recall walk stopped.
- [ ] **Process documents [compaction.process_documents]:** List each path you reread, or state this thread has none.
</proof-of-work>
</docs>
