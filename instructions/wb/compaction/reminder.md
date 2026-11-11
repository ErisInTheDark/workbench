<!--
Injected into a live turn after every model step once context passes the notice threshold, until the agent starts compaction.
Slots: {context.tokens} current context, {window.tokens} model's full window, {force.tokens} where Workbench stops the turn.
-->
Context holds {context.tokens} of {window.tokens} tokens. Compact now: finish only the step you are in, then run deferred `compaction_start` through <tool id="mcp_call" /> on server `wb`. At {force.tokens} tokens Workbench stops this turn and compacts it for you.
