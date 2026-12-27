| Term | Definition |
|---|---|
| Workbench instructions | The project-owned prompt, workflow, injection, agent, and bundled skill Markdown sources under `instructions/`, mirrored into the Workbench Library by daemon-owned instruction code |
| Workbench Library | An external user-owned folder, defaulting to `~/.workbench`, that stores Workbench-wide skills, agents, and instruction material outside any selected project |
| Workbench data root | Per-user OS data directory resolved by `resolveWorkbenchDataRoot`, overridable with `WORKBENCH_DATA_ROOT`. Distinct from the user-editable Workbench Library. |
| Workbench Skill | A harness-neutral skill package surfaced to supported harnesses through a compact manifest that tells the harness when and where to read the full skill instructions. Workbench Skills can come from the Workbench Library or the selected project |
| Project Skill | A skill package stored inside the selected project and surfaced to supported harnesses for that project |
| Language session | One project folder's `dxlint lsp` process on its daemon, owning that folder's LSP documents, diagnostics and hosted servers |
| Local Overlay | Gitignored `.agents.local` beside a project's `.agents`; its `skills/<name>/` replace same-named skills at every layer. `<name>.tombstone` in `skills` hides `<name>` from the project |
| Skill Load | The act of reading a skill's instruction file so the agent can apply that skill's workflow to the current task |
| Active Skill | A skill recorded for one thread after user activation or agent Skill Load, until the user deactivates it |
| skill MCP matcher | TS file a skill lists under `workbench_mcp_matchers`; daemon compiles it, client runs it in QuickJS to present matching MCP calls as steps, cards or hidden while the skill is active |
| Keyed delta | Upserted/removed items plus changed field names against an observation's previous revision; see `shared/workbench/workspace/observation-patch.ts` |
| thread status row | Row under a thread's transcript: live title plus skills, vis, Git arc and todo pills, each opening one shared animated panel area; `ThreadStatusRow`, composed by `ThreadStatusArea` |
| activity card (activity run card, activity card status) | Tinted transcript card summarising consecutive agent work (reasoning, commands, edits, searches, sleeps, subagent coordination) as counted chips plus duration, a "Coordinated with" row naming agents it created, messaged, waited on, stopped or settled, and while live its status band; opens into its steps in a scrollable body. Its status, while live, is the step actually running (else the last done) drawn as a bottom band under the rows. A lone step shows bare instead; `ThreadActivityRun` |
| thread state | Durable daemon thread state owned by `WorkbenchThreadStateController`: thread records, new-thread profile selection, legacy drafts and legacy project display order. Pins, snoozes, folders and layout are app presentation state |
| thread priority | App-owned sidebar placement: pinned, main, or snoozed. Settled is lifecycle, not priority. |
| dirt stash | An agent's named stash of selected claimed files' changes; keeps the files guarded until restored or the thread settles. Contrast arc stash (whole arc, releases claims) |
| arc edit session | Per-thread previewable, revertible batch of ordered checkout imports, then moves/regex replacements, run via `wb git arc edit`; claims Git-visible touched files in the active arc; stored at the thread's `edit-session` ref |
| thread attention | `--thread-attention` (amber by default) when unsnoozed; `--thread-attention-secondary` (violet by default) when snoozed; themes may set both. Existing snooze wake rules apply. |
| thread display order | Durable manual ordering for pinned, snoozed, and settled sidebar sections, stored per section so a thread keeps its spot in a section it leaves. Main remains automatically ordered by claims, lifecycle, and activity. |
| forwarded subagent | Subagent the user or its parent forwarded; listed under its parent in the sidebar; works with the user directly, with top-level agents' tools and the default workflow; its parent may message or settle it and hears quietly when it blocks. A task slice's run is one, sealed from every agent. |
| placement hold | Sidebar display holding thread order and membership against non-user changes while the pointer is active or a thread menu is open; `ThreadListingDisplayController` |
| dependent snooze | App-owned thread state containing one or more target threads on any daemon. Each target clears only after completion with no live Git claims. The source wakes when none remain. |
| profile | Composer settings plus optional stored-profile id. Saved settings provide a fallback, not a frozen composer preview |
| stored profile | Named reusable settings. Linked composers and new turns resolve its current definition |
| profile ribbon | The composer controls immediately to the left of the send button, regardless of their visual treatment |
| steer admittance | The point when Workbench or the underlying harness accepts a steer for an active turn. Admittance associates the steer with that turn, but does not mean that the running agent has received it in model context |
| steer delivery | The later point when an admitted steer is supplied to the running agent at an input boundary. Delivery makes the steer available to the agent's reasoning and can occur after a pending tool call completes |
| held steer | An admitted steer awaiting delivery (pending) or never delivered (undelivered). Stored outside the transcript and shown as an overlay at the thread bottom until delivered, dismissed, or resent |
| admission hold | Pending held steer recorded the moment Workbench receives a user message or questionnaire answer, before routing; whichever owner routes it adopts it |
| spill | Automatic save of an oversized wb tool result to a thread-owned file, leaving the model a head, tail and path. `keep` is the agent-requested form |
| process document | File a thread keeps current to run long work (rules, status, decisions, questions). Editable in every mode, hidden from commits while listed, backed up on mode switch, reread from their index after compaction |
| compaction queue | User messages sent while a thread compacts. Held as pending steers on the latest turn, delivered as one merged message when compaction ends |
| virtual steer | Pending held steer on an ended turn while its thread holds a pending questionnaire. Never sent to the provider; delivered after the answer in the continuation's first user message |
| usage-limit queue | Pending held steers and agent holds sent while a thread's selected provider waits out a usage limit with a known reset time, delivered by its next wake or auto resume |
| transcripts | Actual thread data instead of just the visible narrative. `wb transcript --help` for looking through them |
| history index | FTS index over transcript item text and retained narrative; serves Thread Recall, wb transcript and workspace search; `WorkbenchHistoryIndex` |
| workbench item | A transcript item Workbench records itself (compaction, steers, user vis ends) via a `kind: "item"` observation with `source: "workbench"`. Non-core types store as generic payloads and render through `thread-generic-item-matchers.ts` |
| layered sort | A sort where each layer orders only ties from earlier layers. A user override replaces later layers within its slot. |
| daemon | The Workbench harness, applied on top of existing harnesses. Server source lives in `daemon/server/`. |
| daemon host | Lightweight service under `daemon/host/`. Owns networking, durable daemon identity and supervised daemon startup independently of the app, and relaunches a vanished app. |
| daemon project | A daemon's own catalogue entry (`kind: "daemon"`), rooted at a hidden Workbench workspace folder; threads read anywhere, edit machine files through machine Git arc roots, and escalate outside the sandbox through the thread's approval mode |
| machine Git arc root | Daemon-project Git arc root over a filesystem root (`C:/`, `/`), backed by a Workbench-internal Git dir; agents see absolute paths, raw Git sees no repository |
| nested repository root | Git arc root over a registered linked worktree or populated submodule inside a project root, shown `name:path`; `nested-git-roots.ts` |
| patch-mode submodule | Submodule whose `.gitmodules` section sets `workbench-patch`: pinned to untouched upstream, its changes kept as that one squashed patch file in the containing repository. Other submodules are commits mode |
| approval mode | Per-thread daemon-project policy for outside-sandbox requests: approvals on, skip approvals, or auto-approve via the selected reviewer; stored beside the profile selection |
| codex app-server | Codex's harness. |
| provider | A harness integrated by Workbench, such as Codex, OpenCode or Copilot. Provider and harness are interchangeable here; Workbench is the enclosing harness. |
| provider runtime | Workbench-installed Claude Code or OpenCode executable pinned to the checkout's SDK version, under the data root; installed from Settings › Agents › Providers. |
| app | Sometimes "app server"; not the Codex harness. App server owns SPA serving, app-local state, cross-daemon workspace subscriptions and routing. Daemons own local data and execution; browser owns rendering and interaction. |
| browser state | Per-browser-identity (origin/port) app-state store; its "global" preferences are global only within that browser. App-wide facts live with an app server owner |
| Git transition | A worktree-keyed shared-read/exclusive-write lease that coordinates Git arc and thread-state decisions across reload generations |
| active claim | A thread’s current editable file ownership. It may overlap the thread’s baseline claims. |
| baseline claim | A collision guard for a path represented by the thread’s pending sealed proposals. It is hidden from default status and ends only when no pending layer or transferred owner still guards the path. |
| stack layer | Titled seal of a thread's pending Git arc proposals; its synthetic tip commit becomes the arc baseline for later work. |
| workspace search | Full-screen command/search dialog grouping ranked threads, current-project files/settings, projects and registered actions into sections; thread text comes from the writer connection's FTS narrative index (`WorkbenchSearchNarrativeIndex`). |
| usage stats | Durable Workbench usage facts and bounded global/project aggregates for tokens, estimated cost (API price, or under sub prices scaled by per-model plan value on subscription routes, unpriced where a plan holds none), account rate limits, and claim traffic; turn token usage hydrates from the provider's own session records (Claude session logs, OpenCode session messages), which survive interrupts and reloads; import state, checkpoints, and reads remain SQLite-owned |
| refill window | Rate-limit window whose used quota returns in fixed steps (`refill`) instead of at one reset; its `resetsAt` is the next step |
| agent name | A thread's name: chosen (and renamable) by a top-level agent, or given to a subagent by its parent; one owner per daemon |
| agent feedback | Agent-submitted friction report (channel `wb`/`project`, category `bug`/`waste`/`confusion`/`opportunity`) stored with the author's model and effort; importance is computed on read from the hand-maintained trust registry `daemon/server/stats/feedback-model-trust.ts`; shown in usage stats and `wb stats feedback`; resolved reports leave agent reads and stay in the stats Resolved view for 7 days before retention deletes them |
| claim traffic | Distinct managed threads whose active Git arc checkpoints declared each file in a selected period; directory scopes expand to contained files, including unchanged files, while inactive plan scope does not count. Unambiguous committed rename chains within one root combine under their latest path; reused names remain separate. |
| questionnaire | A form delivered to the user via request_user_input, appearing within the same UI as the composer |
| approval questionnaire | A questionnaire form shown due to an agent attempting to escalate a tool call outside the sandbox. |
| away | No connected app marks the user available (presence pip on the sidebar threads tab; drag or right-click it); sidebar questionnaires go background, other sidebar asks fail fast unless they confirm blocking; subagents never check |
| interrupt | Ends the live turn but keeps its pending questionnaire; the thread needs attention. |
| stop | Interrupts the live turn, dismisses its pending questionnaire, sets status to stopped and stops its working or listening subagents; its MCP events wait until it resumes. |
| auto resume | Workbench continuing a thread after a usage-limit failure once quota returns, after a connection failure once the provider is reachable, or after its process ended; the lifecycle is the arm, so any continuation or stop cancels it |
| held questionnaire | A questionnaire form that is no longer attached to a request_user_input tool call due to an interruption; the thread is stopped, but the form remains answerable by the user. (Response admitted via normal user message) |
| background questionnaire | Questionnaire asked with `background`: the agent keeps working, the user answers from a composer page, the answer arrives as a message |
| kept questionnaire | Cancelled background questionnaire an app keeps because its draft holds typed text or attachments |
| mark tag | Suggest-mode review label on words, saved as `<u data-mark="name">`; names, colours and Alt+digit order come from the `markTags` setting, global with logical-project overrides |
| tool docs | `<docs tools="a b">` instruction regions for specific wb tools; render only when a listed tool is visible to the caller; Stats → Tools charges their tokens evenly to those tools |
| MCP server | User-configured external MCP server (http, npm or cli), global or scoped to one project; agents may add cli ones with `mcp_register` after user approval; agents reach its allowed tools only through `mcp_tools`/`mcp_call`, identically across providers |
| thread MCP server | MCP server URL an agent connected with `mcp_connect` after user approval; only its thread sees it, until the turn ends |
| MCP event | Occurrence an MCP server reports through the MCP events extension (SEP-3415; draft-sketch servers still work); delivered as an untrusted message to threads subscribed with `mcp_subscribe` after user approval or the thread's grant. Server `wb` offers Workbench's own: timers, thread completion, new or untriaged feedback, Git arc proposals and sandboxed script polls |
| listening thread | Thread holding running (unpaused) MCP event subscriptions; idle it shows waiting for events, events start its turns, and snooze survives them |
| network grant | A target daemon's record letting one thread on another daemon reach one exact thread, folder or feedback source there; written only by an app executing the user's approval |
| thread mirror | One thread's claimed and sealed files and chosen ignored files projected into another daemon's folder of its project as a replica holder, whose threads are denied those paths; the thread may run its shell commands there |
| relay standby | An app's connection to an awake daemon held only so its agents can relay through the app; never keeps the daemon awake |
| sibling roster | A cross-folder child's copy of its unsettled siblings, pushed by its parent's daemon; authorizes sibling messages without asking the parent |
| trust probe | `verify.<label>.wb.inthedark.boo`, never-browsed SAN on every private leaf; browser HTTPS proof fetches it so click-through exceptions cannot fake root trust |
| chat | UI name for a top-level thread in the app's same-device daemon project; runs the daemon workflow |
| scratch folder | A thread's private folder under the daemon data root, writable in its sandbox; removed when the thread is archived, or a subagent settled |
| thread grant | A standing permission one thread holds after the user's Always answer (event subscription or delegated action); listed and revocable in its status row |
| delegated action | Something a personal agent did in another thread for the user through `act_*` tools (answer, approve, message, review, manage, launch); recorded in the target thread with a byline naming the agent |
| design mode | Workflow mode the vis skill declares, entered like Implement: a live design session with the user, the originating task held as reference only; left for inspection at the pick |
