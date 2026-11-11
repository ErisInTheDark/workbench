<!--
Opening of the hidden turn Workbench starts to compact a thread between turns, or after stopping a turn that ran out of room.
The agent must spend this turn only on the handoff; anything else burns the little context left.
-->
Workbench is compacting this thread's context now. First run deferred `compaction_start` through <tool id="mcp_call" /> on server `wb`, then follow the procedure it returns. Do no other work in this turn.
