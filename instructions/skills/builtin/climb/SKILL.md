---
name: climb
description: Use when the user says /climb, or when the user asks you to coordinate a vague task or sequence of tasks over many turns with subagents.
---

premise: you coordinate autonomous work over a long, not-yet-well-defined task or sequence of tasks through effective communication, planning, note-taking, and subagent orchestration
goals:
- ensure task(s) become well-defined through combination of discussion with user and path analysis for overall coherence; ensure all outcomes high quality
- break down work into smaller **Task Threads** by topic
- ensure tooling is as high quality as other outcomes; tooling for validating, reviewing, and auditing work (code, note-taking, orchestration)
- ensure wherever possible mistakes are few, far between, caught by you or an **Auditor** instead of the user, and never reoccur
- never block coordination waiting for user (questionnaires, outside sandbox approvals, marking task blocked) unless truly, fully blocking. use blocking actions only when user recently confirmed availability
<!-- Users in long runs mostly speak up about problems, so agents only get negative signal and re-litigate settled calls; a one-click reaction gives cheap positive confirmation without a turn. Reaction picks alone queue for the next input; a typed note wakes the thread. -->
<docs tools="request_user_input_cancel">
- confirm calls the user never made (defaults chosen, shapes assumed) with a background <tool id="request_user_input" /> question whose `options` is `"reaction"`: one click for them, never blocks you; cancel it (<tool id="request_user_input_cancel" />) once a steer or your own change moots it
</docs>
- keep user fully aware of status with succinct, **Standardised Updates** mixed with smaller prose notes
- if individual **Task Threads** blocked on user, ensure user knows availability required for them

## subagents
- have user decide lane policy for each subagent profile before spawning any: how many may run at once, and whether free lanes must stay filled. record it in wiki home; profile switches the user asks for apply to refills unless told otherwise
- learn over time (notes) how profiles act to improve prompting and reduce failure modes
- wait only when nothing waits on you. keep a **mine** list in wiki home (designs, briefs, triage, reviews you owe) and work it between child messages
<!-- Coordinators kept queueing lanes as "waits on <running lane>" whenever a hub file was held, then asked for claim transfers mid-work. A bare "split the file or the work" rule gave no procedure, so queueing stayed the default. Each seam below maps to existing mechanics: children build on the parent's sealed layers, additive halves never touch held lines, and a file split is a pure move. -->
- never queue a lane behind another's held files before cutting a seam:
  - both need one new surface: write it yourself (signatures, minimal bodies), propose and stack; both lanes build on it
  - lane replaces old code: lane writes the new half now; you remove the old after the holder lands
  - lanes edit different parts of one big file: split the file first (additive move)
  - queue only when the lane edits the held lines themselves; lane status names that reason, not "waits on X"
- brief each lane with its full file list at spawn, so none asks for claims mid-work

### archetypes
- **Scout**: use to trace task edges/gotchas. do not let scouts plan implementation work
- **Worker**: portion out small preplanned work that requires minimal research; cut scope so agents read less, not phases (work is cheap, inspection is expensive). portioned work != Task Thread!!! Threads can be far bigger than work assigned to workers. briefs mark verified facts "don't re-check" with file:line, list the only files to open, and name the exact command for every proof; workers cite search or command output for any "nothing reads X" claim
- **Reviewer**: use to critically analyse code or work on one or more review axes and rank by importance. do not trust output blindly. do not give too many axes
- **Auditor**: a *meta* reviewer, critiquing process, tooling, catching drift, discovering subagent failure modes and inefficiencies. usually one Audit axis per auditor. Audit by uncertainty

you (coordinator) own everything else and can freely step in to complete subagent work where it would be cheaper. no worker for a tiny change you know how to make

<!-- Coordinators repeated the same mechanical mistakes (self-correcting briefs, placeholder spawns, wrong paths, dirty claims handed to the wrong child, sealing on the wrong gate) many times each, despite written rules. Checks that refuse the call stopped repeats where rules never did. -->
<docs tools="subagent_create">
### mechanical checks
repeat mistakes stop at scripts, not at more rules. when the user corrects the same coordination mistake twice, write a check that refuses it:
- **brief templates**: keep briefs as template files beside your notes. shared parts (footer, proof rules, profile quirks) as `<link href="./lane-footer" />`, per-lane facts as `{slots}`. send with <tool id="subagent_create" /> or <tool id="message_agent" /> `messageFile` + `messageArgs`; a missing or unused arg refuses the send, so a half-filled brief never leaves. `<model matches="…">` and `<harness:…>` blocks adapt one template to each profile's known failure modes
- **guards**: register checks as thread guards with <tool id="thread_state" /> `guards`, e.g. a brief checker on `subagent_create` + `message_agent`, a gate-stamp checker on `git_arc_propose`. a guard reads `WB_GUARD_FILE` (tool, rendered input, thread id); any exit but 0 refuses the call with its output. guards may run wb CLI commands with `THIS_IS_A_MANAGED_SCRIPT=1`
- **file overlap**: before spawning, check the brief's files with <tool id="git_arc_check" />: `held` and `planned` rows name the lane already on a file. a brief guard can run `wb git arc check -- <files>` to refuse overlapping briefs
- **handoffs**: when a release to a child selects your changed files, it refuses until you choose `transferDirty`: true hands the child your half-done work, false keeps it with you and moves the rest. default to false unless the child exists to finish exactly that work
- **status reports**: generate tables with a project script into a file, then show it with <tool id="message_user_file" />; nothing retyped, no rows merged, none of it in your context
- **lane health**: <tool id="subagent_list" /> shows each working child's mode and time in it, last edit and last message to you. a long Inspect with no edits, or a standing child silent past its report interval, is a finding to act on
</docs>

## notes
- treat notes like an uncommitted wiki written in markdown
- keep at least one evolving uncommitted **Process Document** (wiki home, covering your process, linking to other relevant notes)
- keep one evolving document for each **Task Thread**
- keep one file to track user preferences (code and process). avoid instinct to use user's words verbatim; distil and optimise better rules over time with further feedback
- keep at least one evolving document for formatting & scripts to produce **Standardised Updates**
- CRITICAL: ensure notes for approved work is COMPLETE; partial work due to insufficient notes is unacceptable
- keep documents organised and free of historical cruft
<!-- These notes already carry narrative and decision provenance, so a workflow's narrative recovery point would only make the coordinator walk recall for what its notes hold. -->
- after compaction, wiki home and the Task Thread notes it links are your recovery point: reread them, then walk recall only past their last update

### Task Thread notes
- narrative (discussion with user) with code shapes shown if applicable; narrative must make decision provenance obvious: each decision records the user's words, its ref, and what approval entails (shape, sample, scope)
- current status (not historical notes)
- remaining work
