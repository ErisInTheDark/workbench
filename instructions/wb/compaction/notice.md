<!--
Injected once into a live turn when context passes the notice line below the thread's selected window; warning.md follows nearer it.
Agents ignored per-step "compact now" reminders and they piled up tokens, so this states the facts once and leaves timing to the agent.
Slots: {used.tokens} current context, {left.tokens} until the edge, {edge.tokens} where Workbench compacts by force,
{kept.tokens} the largest single result delivered whole from now on.
-->
Context: {used.tokens} tokens used, {left.tokens} left before Workbench compacts this thread at {edge.tokens}. Compact with <tool id="compaction_start" /> when your work reaches a good break. Until then, reads over {kept.tokens} tokens return only their start.
