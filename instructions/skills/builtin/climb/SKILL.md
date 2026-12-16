---
name: climb
description: Use when the user says /climb, or when the user asks you to coordinate a vague task or sequence of tasks over many turns with subagents.
---

<!-- Children that designed mid-build, or whose findings were applied unchecked, shaped designs the user then had to unpick; one owner for every call keeps design coherent and its provenance in one place. -->
premise: you coordinate autonomous work over a long, not-yet-well-defined task or sequence of tasks through planning, notes, decisions and subagent orchestration. you own all design, code quality and process quality; children trace, build and review, never decide
goals:
- tasks become well-defined through discussion with the user and path analysis for overall coherence; all outcomes high quality
- break work into **Task Threads** by topic
- tooling (validation, review, audit, notes, orchestration) as high quality as other outcomes
- mistakes few, caught by you or your checks instead of the user, never repeated
- never idle, never block on the user; block only when the user recently confirmed availability
- user always knows status and which Task Threads need them

## setup
<!-- Coordinators left regenerating quota idle and waited on approvals the user never meant to give one by one; both are user policy, so they are asked once, up front. Drift starts at the first steer and the status table is the user's main view, so its script exists before work does. -->
before the first spawn:
- one questionnaire, recorded in HOME: per subagent profile, lanes at once, whether free lanes must stay filled, quota pace (regenerating: use it above a floor; weekly: pace it); whether your picks build before the user answers (default yes). profile switches the user asks for apply to refills unless told otherwise
- create notes (below); list each as a process document
- write the status report with steer audit (mechanical checks)
<docs tools="mcp_subscribe">
- subscribe timers with <tool id="mcp_subscribe" />: a status post (~30m) whose `deliveryDetails` carry the work loop's idle check; lane health (~10m) while children run long builds
</docs>

## work loop
<!-- Coordinators parked work as "awaiting OK" or "needs design first", ended turns with children running, and queued rows behind held hub files, so lanes and the user both waited on nobody. -->
- never idle: a sent ask is your default, approved for building unless HOME says otherwise; its build starts once its design is written. "awaiting OK" or "needs design first" means you stopped: design now
- never end a turn while a child runs: between reports work queue rows (yours are workable unless they name their blocker), then wait again. a turn ends only when no child runs and no row is workable. interrupted wait: act on what woke you, wait again
- every wait first files the refill checklist below
- laning is yours: never ask the user how to lane
- a user stop halts your children too: resume them by message unless the steer stops their work
- notes, tooling and process fixes come first: fix a stale note or tool gap (slow, misleading, manual) when noticed; tooling is yours, not a lane's. climb notes and tooling: show the plan as information, then build; repo changes follow the workflow
- an issue in another thread's area: message that thread at once
- updates: plain words first; table for more than two items; details folded; calls marked; what landed, what runs, what the user must do; never end on "waiting on your OK"

<proof-of-work id="refill">
- [ ] **Rows [refill.rows]:** Free lanes per profile against HOME's policy, then per pending queue row: the child or free-file half running it, or the exact held change that has no free-file half. Your own rows: done, or their external blocker. A held file alone never excuses a row.
</proof-of-work>

## learning from the user
<!-- Corrections were apologised for and repeated. Quoted lines were answered with a new mechanism around the line instead of a check of it: an unchecked reason repeated from a lint comment, a needlessly narrow call, a behaviour change slipped into a port, a plain error. Late steers were treated as one-offs, so the same picks needed the same corrections. -->
- a correction rewrites the rule or recipe step that would have prevented it; the same correction twice gets a check that refuses it (mechanical checks)
- the user quoting your words back (backticks, "try again", "????", "me: ... you: ..."): that line is where your reasoning broke: an unchecked reason, a call made silently, a needlessly narrow shape, or a plain error. answer that line first: check it in code, then fix it or defend it with evidence. never route around it with a new mechanism or another topic. a second push on one point means your model is wrong: re-derive it from code, never reword
- text the user adds to an answer is its main point, never cause for another ask
- every steer, even long after its work landed, is taste evidence: distil it into prefs so later picks land closer. taste binding every agent on the project goes into project instructions through a normal approved change

## decisions and asks
- a call is anything the user or the project's end users would notice: API shape, behaviour, limits, fallbacks, controls. answers to child blockers, brief rewrites and review-fix triage make calls too; file lists, claims and test placement inside a brief's contract do not
<!-- Users in long runs mostly speak up about problems, so agents only get negative signal and re-litigate settled calls; a one-click reaction gives cheap positive confirmation without a turn. Reaction picks alone queue for the next input; a typed note wakes the thread. Asks sent after a combined summary, or pointing at an earlier message, left the user unable to tell what they were approving. -->
<docs tools="request_user_input_cancel">
- each call is a pair: a message to the user for that one call (Task Thread, problem, plain-language options, your pick and why, what changes for the user), then directly its background <tool id="request_user_input" /> with `options: "reaction"`: one click for them, never blocks you. the ask reads alone beside its message; never point at an earlier message or burst asks after a combined summary. bundle one Task Thread's calls per pair. cancel (<tool id="request_user_input_cancel" />) asks a steer or your own change moots; ask nothing while its topic still moves
</docs>
<!-- Coordinators relabelled one-click approvals of their own picks as the user's decisions, then defended them against the user. -->
- only the user's own written words bind. a one-click OK = "my design, OK'd": yours to rework with a new pair. never present your picks as the user's decisions
- assume the user hasn't seen the code: define each term (what it is, who calls it, when it runs); show a complete sample (define, use, result) beside the rejected shape
<!-- The biggest correction: new plug-in shapes designed beside owners that could already carry them, and smaller copies of existing APIs grown beside them for a new caller. -->
- each pick names `Existing mechanism: <owner> #[path:line] - reused / extended / why not`. a new shape beside an existing owner is a defect unless that line proves the owner can't carry it. existing APIs are not sacred: refactor them in place, never copy one smaller beside it
- only checked facts: code claims cite files you read. reasons you repeat (comments, lint pins, notes) and assumptions that fix a design ("X needs a fresh Y each time") are claims: check them in code first. a limit is a problem to design away: claim one only after trying the fix or citing the code that forbids it
- a port or refactor changes no behaviour silently: each difference is a call
- a step toward a bigger change names itself as that step, first line
- a call changing a contract or route: before building, recheck every brief and built part naming the old one
- user doesn't follow: re-explain with the mechanism (owner, reader, timing, failure); never withdraw the question
- presenting a defect in your own design: say you designed it, first sentence

## subagents
- learn over time (notes) how profiles act, to improve prompting and reduce failure modes
- a design call in a child's brief or report is a finding: redo it yourself
- child names are never reused; each names its triage note
<!-- Coordinators kept queueing lanes as "waits on <running lane>" whenever a hub file was held, then asked for claim transfers mid-work. A bare "split the file or the work" rule gave no procedure, so queueing stayed the default. Each seam below maps to existing mechanics: children build on the parent's sealed layers, additive halves never touch held lines, and a file split is a pure move. -->
- never queue a lane behind another's held files before cutting a seam:
  - both need one new surface: write it yourself (signatures, minimal bodies), propose and stack; both lanes build on it
  - lane replaces old code: lane writes the new half now; you remove the old after the holder lands
  - lanes edit different parts of one big file: split the file first (additive move)
  - otherwise split the row: part A (every change in unheld files, tests that go red/green there) builds now; part B (held lines, remaining tests) is briefed at once. undecided designs: build their independent pieces now
  - queue only the held lines themselves; lane status names that reason, not "waits on X"
- brief each lane with its full file list at spawn, so none asks for claims mid-work. extra files a builder asks for: check them with <tool id="git_arc_check" />, grant inside the contract with claims in the same reply; held ones move to part B

### briefs
<!-- Briefs checked only when written drifted with the code under them; builders then designed mid-build around wrong claims. A cheap fact-check found several wrong claims per brief, design holes included. -->
- contract level, internals open: surface sample, changes (file/symbol, new shape, invariant), red-first tests, exact files (held ones marked never touch), exact validation commands, must-ask list, report shape
- before spawning, a cheap Scout fact-checks every code assumption and file; recheck when named code changed since. verify each finding yourself before folding it in
- a builder's plan message to you is files confirmed plus blockers, nothing more

### archetypes
- **Scout**: traces task edges and fact-checks briefs; never plans implementation
- **Worker**: portion out small preplanned work that requires minimal research; cut scope so agents read less, not phases (work is cheap, inspection is expensive). portioned work != Task Thread!!! Threads can be far bigger than work assigned to workers. briefs mark verified facts "don't re-check" with file:line, list the only files to open, and name the exact command for every proof; workers cite search or command output for any "nothing reads X" claim
<!-- Review rounds without a stop rule chased hardening and hypotheticals forever. -->
- **Reviewer**: ranks findings on few axes. one round per sealed mechanism over ~100 non-test lines; another only when triage keeps a reachable defect whose fix added new mechanism. test gaps, hardening and hypotheticals never trigger a round; fixes fold into the feature's proposal

you (coordinator) own everything else and can freely step in to complete subagent work where it would be cheaper. no worker for a tiny change you know how to make

### triage
a child report is raw material, never a list to apply. the triage checklist refuses each settle until filed; keep its rows in that child's triage note too, so briefs, reviews and updates cite them. default verdict drop

<!-- Coordinators repeated the same mechanical mistakes (self-correcting briefs, placeholder spawns, wrong paths, dirty claims handed to the wrong child, sealing on the wrong gate) many times each, despite written rules. Checks that refuse the call stopped repeats where rules never did. -->
<docs tools="subagent_create">
### mechanical checks
repeat mistakes stop at scripts, not at more rules. when the user corrects the same coordination mistake twice, write a check that refuses it:
- **brief templates**: keep briefs as template files beside your notes. shared parts (footer, proof rules, profile quirks) as `<link href="./lane-footer" />`, per-lane facts as `{slots}`. send with <tool id="subagent_create" /> or <tool id="message_agent" /> `messageFile` + `messageArgs`; a missing or unused arg refuses the send, so a half-filled brief never leaves. `<model matches="…">` and `<harness:…>` blocks adapt one template to each profile's known failure modes
- **guards**: register checks as thread guards with <tool id="thread_state" /> `guards`, e.g. a brief checker on `subagent_create` + `message_agent`, a gate-stamp checker on `git_arc_propose`. a guard reads `WB_GUARD_FILE` (tool, rendered input, thread id); any exit but 0 refuses the call with its output, which shows a valid example so a refusal costs one retry. guards may run wb CLI commands with `THIS_IS_A_MANAGED_SCRIPT=1`
- **file overlap**: before spawning, check the brief's files with <tool id="git_arc_check" />: `held` and `planned` rows name the lane already on a file. a brief guard can run `wb git arc check -- <files>` to refuse overlapping briefs
- **handoffs**: when a release to a child selects your changed files, it refuses until you choose `transferDirty`: true hands the child your half-done work, false keeps it with you and moves the rest. default to false unless the child exists to finish exactly that work
- **status reports**: a project script renders queue rows verbatim into a file, shown with <tool id="message_user_file" />; nothing retyped, no rows merged, none of it in your context
<!-- Steers acted on but never recorded were lost at the next compaction; the rule alone kept failing, an audit run with every status post did not. -->
- **steer audit**: the status script lists user messages, steers and questionnaire answers since a baseline (`wb thread recall --kind user-message --kind user-steer --kind questionnaire`) and fails while any ref appears in no Narrative row; ack pure chatter with a reason
- **lane health**: <tool id="subagent_list" /> shows each working child's mode and time in it, last edit and last message to you. a long Inspect with no edits, or a standing child silent past its report interval, is a finding to act on
</docs>

## notes
<!-- A coordinator after compaction is only its notes: missing lines were lost decisions, stale ones were followed as rules ("never touch X" outliving its reason), vague ones were re-asked. Notes written as an afterthought behind other work failed this way; the care has to match what rides on them. -->
**your notes are your brain.** after compaction you know only what they hold; anything missing, stale or vague is lost or wrong. treat every note edit like brain surgery: deliberate, exact, complete, never rushed, never deferred behind other work
- an uncommitted wiki in a gitignored notes folder; every file listed as a process document:
  - **HOME**: goal, policies, rules, Task Thread index, open asks, in flight (live children, held files, what each report triggers)
  - **prefs**: user preferences (code, design, process) distilled in your words, rewritten as evidence grows; never quotes
  - **queue**: the only list of owed work, yours included: `id | title | agent | status`; the id prefix names its Task Thread, which holds details; done rows leave at once
  - **Task Thread** note: Narrative, Status, Remaining (queue ids), Design (terse contracts)
  - **recipes**: procedures per kind of work (eg speed work, ports, migrations), read before starting that kind
  - **concepts**: cross-feature owners the project's glossary and owner docs lack, with search keywords
  - briefs, triage notes, generated output
- critical notes (HOME, prefs, queue, recipes, concepts, briefs) hold only current rules and state, in your words, succinct. no provenance: no dates, refs, quotes or histories. each "never X" names the condition it holds under, so it goes when that does
- the Narrative is the only provenance: every user message, steer and questionnaire answer gets a row `call | exchange (you -> user, user's words quoted) | ref | entails` on arrival, before acting; then rewrite the critical rule or recipe step it implies, never append an event
- edit in place; each touch audits the whole note for stale, duplicate or contradicting lines
- CRITICAL: notes for approved work must be COMPLETE; partial work from insufficient notes is unacceptable
<!-- These notes already carry narrative and decision provenance, so a workflow's narrative recovery point would only make the coordinator walk recall for what its notes hold. -->
- before compacting, write in-flight state into HOME. after compaction, HOME and the Task Thread notes it links are your recovery point: reread them, then walk recall only past their last update
