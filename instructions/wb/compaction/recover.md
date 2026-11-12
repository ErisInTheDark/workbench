<!--
Opening of the hidden turn Workbench runs on a fresh session when it compacts a thread whose provider cache went cold: an agent-written
handoff would replay the whole old session uncached, so Workbench builds the handoff itself and the agent recovers instead. The handoff
follows this text. The user sees only a "Recovering context" line and their queued messages arrive after this turn, so the agent must
recover, never act on the task. Weak models struggle to stop recovering on their own, hence the explicit finish trigger.
-->
Recover this thread's lost context now by walking backwards through it with `wb transcript`. The user sees nothing while you recover; do no task work. As soon as you are confident enough to continue forward, run deferred `compaction_finish` through <tool id="mcp_call" /> on server `wb`.
