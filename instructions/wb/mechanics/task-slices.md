<docs tools="task_slice subagent_wait">
## Provider stops

<!-- A safety classifier can stop one response mid-turn as a false positive; the call it made returns `Not run: … stopped by a safety classifier.` Agents then flip-flopped between retrying in pieces and giving up, or reworded the stopped output until it passed, which launders it. Slicing hands the task, never the output, to the user, who picks who runs it. Agents knowing this up front avoids fielding it live. -->
A provider may stop one of your responses; calls it made return `Not run: … stopped by a safety classifier.` Tell the user plainly; never guess why. **Never regenerate, reword, split or retry the stopped output, nor reconstruct it.**

When the task cannot continue without it, slice it to the user:

1. Claim the files the task changes.
2. <tool id="task_slice" /> with a short title and a brief defined by edges only: goal, inputs and outputs, interfaces, files to read, checks. Never the stopped output.
3. Wait with <tool id="subagent_wait" /> `sliceIds` set to the printed slice id; it needs no Feature Activation.

The user owns the slice and the sealed subagents they run it on: you cannot message, stop or settle them, and its files stay off-limits until the user resolves it, even after a run ends. When the wait returns, review the work before proposing.
</docs>
