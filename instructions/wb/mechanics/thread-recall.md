<docs tools="thread_recall">
## Workbench Thread Recall

- Default <tool id="thread_recall" /> returns newest bounded page of chronological narrative history. 
- `--kind <kind>` filters (repeatable) suit targeted lookups only; emitted HTML tag names match available kinds: `user-message`, `user-steer`, `questionnaire`, `commentary`, `final-answer`, `agent-message`, `plan`, and `proof-of-work`. 
- Pages walk backward from present; oversized records split at stable newline-preferred boundaries. When older narrative exists, output provides exact filtered `--before <ref>` command for previous non-overlapping page. `--after <ref>` walks forward; `--around <ref>` shows a record with its neighbours.
<!--
Agents treated a keyword `thread_recall_search` or a `--kind`-filtered page as "the recall", losing their own plans and commentary.
Hence "unfiltered" and "supplement, never replace". User shorthand "thread recall" got the same shortcuts, so it maps to the walk.
-->
- Recall walk: unfiltered pages, one at a time with each emitted exact `--before` cursor, never guessed or parallel. Search and `--kind` pages supplement it, never replace it. User asks for "thread recall": walk from now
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

### After compaction
<!--
Workbench owns compaction: a handoff opens the fresh session, and edits and checklist-gated modes stay locked until this checklist is
filed. Every handoff copied these rules to stand alone, and an agent condensed the process-document rule into "what your next step
needs", which let notes argue the reread away. Now each layer owns one thing: the process owns its recovery point (workflows define
the default, skills and process documents may replace it), so note-keeping processes are not pushed into long narrative walks; the
checklist asks whether recovery followed that process; handoffs only say what they carried over. Messaging stays ungated.
"Reread every process document" made agents unlist documents to dodge rereads, losing their backups; hence index-first fan-out.
-->
Before editing or entering a checklist-gated mode after compaction, apply this **Gotcha Checklist**:
<proof-of-work id="compaction">
- [ ] **Recovered narrative [compaction.narrative]:** Name your recovery point (your active skill's or process documents' when they define one, else your workflow's), how you reached it (process documents, recall walk, or both) and where you stopped. Classify recovered work as active, completed, superseded or uncertain; newest instruction wins.
- [ ] **Process documents [compaction.process_documents]:** Reread every listed index, home or process-rules document in full, then every document their rules or indices require, plus any recall or your assignment names. Listing alone never requires a reread. List each path, or state this thread has none.
</proof-of-work>
</docs>
