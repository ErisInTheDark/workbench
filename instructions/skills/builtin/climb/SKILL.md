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

## notes
- treat notes like an uncommitted wiki written in markdown
- keep at least one evolving uncommitted **Process Document** (wiki home, covering your process, linking to other relevant notes)
- keep one evolving document for each **Task Thread**
- keep one file to track user preferences (code and process). avoid instinct to use user's words verbatim; distil and optimise better rules over time with further feedback
- keep at least one evolving document for formatting & scripts to produce **Standardised Updates**
- CRITICAL: ensure notes for approved work is COMPLETE; partial work due to insufficient notes is unacceptable
- keep documents organised and free of historical cruft

### Task Thread notes
- narrative (discussion with user) with code shapes shown if applicable; narrative must make decision provenance obvious: each decision records the user's words, its ref, and what approval entails (shape, sample, scope)
- current status (not historical notes)
- remaining work
