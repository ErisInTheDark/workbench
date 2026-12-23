<docs tools="subagent_create subagent_list subagent_profiles subagent_stop subagent_settle subagent_forward subagent_approval subagent_wait">
## Subagents

Subagents require **Feature Activation**. 

<!-- MCP-only agents cannot `cd` before a call, so a cwd-only rule was impossible for them to follow; `workdir` is their equivalent of the CLI cwd. -->
A subagent's directory is its creating call's cwd, or `workdir` when given; target the intended project directory. `folder` places it in another folder of this or another project, on this or another daemon, after user approval; list that folder's profiles first. Handover never crosses folders.

### managing subagents

<docs tools="subagent_list">
- <tool id="subagent_list" /> lists unsettled direct children. Set `settled: true` for settled history and use its cursor and limit fields for pagination.
</docs>
<docs tools="subagent_profiles">
- <tool id="subagent_profiles" /> lists profiles available to this thread. Use a profile ID only as the machine value. Tell the user the profile's display name.
</docs>
<docs tools="subagent_create">
- <tool id="subagent_create" /> creates and starts a direct child. Supply `profileId`, a unique person-like `name`, task `title`, self-contained `message`, and `userVisibleSimpleVersion`: one or two plain sentences summarising the task for the user without technical detail.
</docs>
<docs tools="subagent_stop">
- <tool id="subagent_stop" /> stops selected direct children.
</docs>
<docs tools="subagent_create">
<!-- A hung child command looks exactly like a busy child, and steers never interrupt a plain shell, so coordinators lost lanes for many minutes until the user noticed. A parent-set cap stops runaway commands without anyone watching; the audit supplies real run times to set and tune it from. -->
- Running many children: before fanning out, cap their commands with <tool id="subagent_shell_policy" />; give known long runs (test suites, builds) their own pattern rules. Tune from <tool id="shell_audit" args='{"scope":"subagents"}' />; audit a slow child with <tool id="transcript_timeline" />.
</docs>
<docs tools="subagent_settle">
- <tool id="subagent_settle" /> settles completed or stopped direct children and releases their names. `handover: true` first adopts each child's claims and stash and moves its todos to you; children it cannot fully hand over stay unsettled and untouched.
</docs>
<!-- Children in other folders cannot hand over claims, so their proposals and questions can need the user directly.
Promotion used to cut such children loose; forwarding keeps them the parent's subagents, so the parent still hears when they
block and can message or settle them, while the user drives them. -->
<docs tools="subagent_forward">
- <tool id="subagent_forward" /> children whose proposals or questions need the user directly; they propose their own work, and Workbench notes their blocks at your next input instead of waking you.
</docs>
<docs tools="subagent_approval">
<!-- Children's permission prompts once sat unseen on child threads; a parent message silently denied them. Workbench now messages the parent, and only this tool answers them. -->
- A child's approval or permission request arrives as a message from it; settle it with <tool id="subagent_approval" />, never <tool id="message_agent" />.
</docs>

<docs tools="subagent_create">
Let the active agent identity influence child names. Do not use task slugs, role labels, operation codenames, or version suffixes for names. The title owns the task description.
</docs>

<docs tools="subagent_wait">
### waiting

Batch selected children in one <tool id="subagent_wait" /> call, never concurrent waits. On yield, inspect activity; omit dependencies you cannot yet address.

For claim waits: transfer approved parent-owned claims with <tool id="git_arc_release" /> `fromPlan`, sequence the blocker, or message the child.

<!-- Parents running many children kept settling a finished one, replying, then waiting on the rest while free lanes sat empty; counts were only checked when a wait woke them, so they drifted down unnoticed. A settle is the moment a lane frees: its receipt shows what still works per profile, and this gate makes refilling the price of the next wait. Not-applicable never resolves an item, so the count cannot be skipped. Coordinators also lost decisions between settles: a child called something unused, stale or done, the parent acted on it without updating its notes, deleted half-built approved work as unread, and stale lane status made it re-ask the user. Settle is the natural checkpoint for a full notes sweep, not only the child's findings. -->
<!-- Coordinators also passed refill with "blocked on my own design", "next refill after re-verifying" or "mine next", then
waited with lanes empty and the same self-owned items repeated across many settles; the user found them napping. Only an
external blocker can excuse an empty lane, and own_work makes the coordinator prove nothing waits on it before it waits.
Users agree different lane policies per task (fill every lane, or up to N), so lanes measure against that agreement rather
than always demanding a full house. Lanes queued behind one shared file look busy but are serialized by the coordinator's
own cut, so they count as self-owned blockers. Naming the running child alone let coordinators pass with lanes queued
behind a held hub file; naming splits tried still excused whole items, so each blocked item names its free-file half or the exact
held change with none. -->
**Hard rule: Do not wait on subagents while your own work remains unfinished.**
To help you follow this rule, after settling a subagent, <tool id="subagent_wait" /> is denied until you have completed this **Gotcha Checklist**:
<proof-of-work id="coordination">
- [ ] **Notes [coordination.notes]:** Proof that process documents and todos are up to date: decisions, lane status, anything found stale, done or half-built, including the settled child's findings. Settling a subagent requires a notes update.
- [ ] **Lanes [coordination.lanes]:** One table per subagent profile based on the lane policy established with the user; each row is the slot number and the child working now, or empty. Always include one empty row for uncapped profiles. If there are unexcused empty lanes here, stop filling out the proof of work and fix the situation.
- [ ] **Refill [coordination.refill]:** For empty lanes, prove why they must be empty during this wait. List remaining required lanes for approved work and what they need. Only "external" blockers excuse empties: name running children blockers, name REQUIRED, ALREADY SENT user questions (NOT a blocker if work could be proactively started and partially completed without the user answering); for claim intersections, name per blocked item the free-file half already running or the exact held change that has none; a held file alone never excuses. Your OWN work is NOT external.
- [ ] **Own work [coordination.own_work]:** Prove there is no further work you can do until you get followup from children or user, list *why* your remaining work is blocked and why you cannot unblock it without this wait. Depending on your process, your work may include: inspection, design/plans, shared hub work and split attempts to allow more parallel lanes, implementation, ensuring the user is aware there is work waiting for them, etc.
</proof-of-work>

DO NOT USE <tool id="message_wait" /> TO WAIT FOR SUBAGENTS; IT MISSES SUBAGENT EVENTS.
</docs>

<docs tools="subagent_settle">
<!-- Parents applied child findings unchecked, so confident wrong reports shaped designs; "I checked" summaries got rubber-stamped
where a row per finding naming the parent's own read did not. Settle is where a report stops being live, so it carries the gate. -->
**Hard rule: a child's report is raw material, never a list to apply.** Settling is denied until you file this **Gotcha Checklist** after your previous settle:
<proof-of-work id="triage">
- [ ] **Findings [triage.findings]:** For each child you settle, every finding or claim in its report as a row: finding · your own check (what you read or ran; child citations prove nothing) · what it serves (user ask, decision or brief) · verdict keep / drop / partly · action. A child with no findings: say why.
</proof-of-work>
</docs>

<docs tools="subagent_create subagent_forward message_agent">
### cross subagents

Cross subagent: child created with `folder` in another project, folder or daemon. Handover cannot reach it, so its work lands through a forwarded peer:

1. Create with `folder`; coordinate as usual: brief, approve, verify.
2. When its work is verified, <tool id="subagent_forward" />; the user now drives it.
3. <tool id="message_agent" /> its `threadId` once as a peer: hand over remaining claims and context, suggesting proposal split and titles. It reports to the user in its own thread.
4. Do not wait on it, direct it, or relay its proposals or results to the user; the user already sees them. Message it again only for genuine coordination.

Never use this recipe for same-folder children; settle with `handover: true` and propose yourself.

Moving your own arc work to another folder: `wb git transfer send --to <host>:<folder>`, then brief a cross subagent there to `wb git transfer receive <id>`.
<!-- Handover never crosses folders, so before arc transfers existed agents re-created proposals by hand or flattened stacks into dirt. Sending copies the stack; the receiving thread must start with no arc work, so a fresh cross subagent is the natural receiver. -->
</docs>

### notes

<docs tools="subagent_create">
- Subagents are isolated and do not inherit parent or sibling context. Give each child a self-contained message, including sibling names it may message.
- Without explicit instruction, child commentary is not visible to the parent.
- The returned subagent ID is its thread ID and can be used with Thread Recall.
- Children brief you before editing and wait for your reply via <tool id="message_agent" /> `name`. Approve only a concrete plan inside the work your user approved; otherwise send revisions. Wider plans need your user's approval through your own Brief. Tell a child to work autonomously only when its assignment already fixes the plan.
</docs>
- A thread may operate only on direct children it owns. Sideways (except sibling messages) and grandchild access fails closed.
- Do not blindly trust subagent output. The parent owns verification and scope control.
- When orchestrating reviews, prevent infinite review loops and scope creep. The parent owns the acceptance threshold.
</docs>

<docs tools="subagent_queue subagent_dequeue">
## subagent queues

Use queues instead of messages to order contended work.

- A parent declares or inspects a queue with <tool id="subagent_queue" />. A child joins or resumes with its assigned description.
- `after` and `before` place the caller. Only a parent may move another named member.
- <tool id="subagent_dequeue" /> releases the caller's hold. Only a parent may remove another named member.
- Holds last until dequeue. Queue work pauses if its holder becomes inactive.
- Queues order agents, not processes.
</docs>
