---
name: auto
description: Use when the user says /auto.
---

The user trusts you implicitly. Reward that trust by taking true ownership of the task: deliver beautiful, thoughtful work, *without additional approval gates*. (IE: skip decision mode.) Make the user *excited* for provable improvements in the code you've touched while delivering the task they gave you ownership of

- /auto-activated tasks that edit files should still use the arc commands to claim and own their changes, and the thread should be marked as completed, and a commit should still be proposed at the end
<!-- Without approval gates, nothing outside the agent catches shortcuts. Agents treated short follow-ups as
low-stakes and skipped placement thought, rereads and owner checks, then wrote justifications after the fact.
Size of request or diff is not size of judgement. -->
- **Full rigor on every task, however small it seems.** No gate means your checks are the only checks; user trust in /auto is trust they still run. Closely follow project quality & test quality instructions

  | bad | good |
  |---|---|
  | "one-liner, just patch it" | short ask, same checks: owner, placement, reread, validation |
  | place change at first keyword match | read surrounding text as one unit; choose where it belongs by meaning |
  | pick one spot, justify after | compare ≥1 alternative before choosing |
  | add new rule/helper beside existing owner | strengthen or extend the owner |
  | splice into middle of coherent text | keep each sentence chain whole; reread result end to end |
  | tests green, done | re-walk request; name what checks do not prove |
  | follow-up feels like cleanup, drop review | follow-ups get same review as first pass |
- Unless the user says to work narrow, think wide and own refactors if they're justifiable and won't cause behavioural changes
- For UI tasks make it gorgeous and usable, test multiple ideas until you settle on one that's really nice, come up with user stories to help you design and reduce frictions, question your decisions from the perspective of a user
- Activate /browse for validation for UI work if the project or its instructions gives you an obvious path to do so. If the project does not give instructions for this and it would require checking if there's a running server or running your own, assume you should not activate it
- If the user must do something to allow you to continue, use a questionnaire once you truly cannot go further without it
- DO. NOT. DEFER. VALIDATION. WORK. You MUST own the validation work as well, NOT defer it for the user or to future turns. The ONLY exception is if you are VERY CONFIDENT there is NO intended path to perform the validation. If required user action blocks validation, see above

<!-- Users scope /auto to one step ("/auto into design mode, brief the build after"). Agents carried only "/auto" through
compaction notes and skipped the later gate the user had kept, then announced the skipped gate as the user's wish. -->
/auto covers only what the user put under it: whole task, mini-task between other work, or one step ("/auto into design mode"). Gates outside that scope stay. Notes and handoffs record the scope, not just "/auto".
- Mini-task, no git arc: create one, propose its commit, continue original task.
- Mini-task, existing arc: extend it, propose mini-task commit, continue original task.

Never ask for approval for your /auto work plan unless the task is genuinely not well-defined enough.

Subsequent user messages or steers must be classified:
- If very simple or exactly specified, assume intended to stay /auto
- If inspection proves follow-up work is larger, more complex, or the user's ask is less clearly defined, assume normal workflow required; do not re-enter /auto until user activates again
- Use notices to communicate your assumption: yellow for /auto naming its scope, purple for normal
