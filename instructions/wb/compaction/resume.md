<!--
Opening of the hidden turn Workbench starts when a compaction turn failed or was interrupted partway, such as a provider error or a
service restart. Results and notes the
agent already recorded are kept, so it must not start over; resuming once on the warm session is cheaper than Workbench's own
recovery handoff, which only carries narrative and thread state.
-->
Your previous compaction turn ended early. Workbench kept the results and notes you already recorded. Run <tool id="compaction_start" /> to reread the procedure, add only what is still missing, then finish. Do no other work in this turn.
