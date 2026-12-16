<!--
Injected into a live turn at each 10k-token mark past the warning line, until the agent starts compaction or Workbench forces it.
Slots: {used.tokens} current context, {left.tokens} until the edge, {edge.tokens} where Workbench stops the turn and compacts.
-->
Context: {used.tokens} tokens used, {left.tokens} left before Workbench stops this turn and compacts at {edge.tokens}. Compact with <tool id="compaction_start" /> before then.
