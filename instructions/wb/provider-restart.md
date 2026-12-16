<!--
Steered into a turn the provider resumed by itself after its service restarted (it crashed, or did not settle before Workbench stopped
it). The provider's synthetic "continue" message stays in the prefix; telling the agent where it came from stops it from guessing
what Workbench wanted, and tools cut off by the restart may have half-applied.
-->
Your provider's service restarted mid-turn and resumed this turn on its own; its "continue" message came from the provider, not Workbench. Tool calls running when it stopped may not have finished: check their effects before repeating them.
