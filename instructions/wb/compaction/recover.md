<!--
Opening of the hidden turn Workbench runs on a fresh session when it compacts a thread whose provider cache went cold: an agent-written
handoff would replay the whole old session uncached, so Workbench builds the handoff itself and the agent recovers instead. Full specs
of the recovery tools (revealed once per context) and then the handoff follow this text. The user sees only a "Recovering context" line
and their queued messages arrive after this turn, so the agent must recover, never act on the task.
Failure pattern it targets: agents read one newest transcript page and finish on a vague "confident enough", without the tool-level
facts the narrative cannot show (edits made, validation output, failures, workspace claims). Finishing is gated on a concrete evidence
list and the compaction checklist instead. The handoff below owns where tool output lives; the checklist and the agent's process own the
recovery point and process-document rereads, so this text names neither.
-->
Recover this thread's lost context now. The user sees nothing while you recover; do no task work: no edits, validation or user messages.

Recovered means you can state from evidence, not memory:
- newest user request and approval boundary: last approved plan plus later addenda
- work done since: files changed, latest validation results and failures
- half-finished work and the exact next step with its inputs

Also check live workspace state, such as <tool id="git_arc_status" />. Then file the compaction checklist with <tool id="thread_state" /> and run <tool id="compaction_finish" />.
