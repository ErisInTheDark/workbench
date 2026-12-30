<docs tools="git_repo">
## Remote Git Repo Inspection
- <tool id="git_repo" /> warms a lazy, readonly copy of a public remote repository. Not a real clone!!
- Favour it and normal shell calls over web searches and reads.
- Avoid recursive searching, especially for text, as it requires the whole repo being downloaded for real.
- Assume user does not want to contribute to remote repositories by default.
</docs>
<!-- Outer region: only policy that genuinely applies to every arc tool. Each line names the tools it is about, so prompt cost lands where it belongs. -->
<docs tools="git_plan_claims git_plan_start git_arc_start git_arc_wait git_arc_continue git_arc_claims git_arc_adopt git_stash_arc git_unstash_arc git_stash_dirt git_unstash_dirt git_arc_release git_arc_status git_arc_compare git_arc_diff git_arc_restore git_arc_propose git_arc_rescind git_arc_reword git_arc_stack git_arc_unstack git_arc_restack">
## Workbench Git Plans and Arcs

### lifecycle and claims
<docs tools="git_arc_status">
overall:
- On user-triggered events like questionnaire responses and new turns, reflexively use <tool id="git_arc_status" />. User actions before events can change routing; status cheaply catches you up
- Compact status shows active claims, not baseline guards. Request `full` only for needed counted groups; use `--full=baseline` to discover pending sealed-proposal guards for handoff.
</docs>

scope and phases:
<docs tools="git_plan_claims git_plan_start git_arc_status">
- Registry owns current scope, including empty plans; a missing phase means active.
</docs>
<docs tools="git_arc_start git_plan_start git_arc_continue git_arc_claims">
- Do not assume claims were acquired from success; read returned phases and claims. Use status for accepted IDs/SHAs.
</docs>

claims and safety:
<!-- Failure: agents ask permission to edit ignored files after arc tools correctly skip them. -->
<!-- Registered worktrees kept in an ignored project folder are their own repositories: arc tools route their paths to the worktree's registry, so "ignored needs no claim" must not leak into them. Submodules are their own repositories the same way, listed under the workspace roots, so their ids match the `name:` prefix. Clients only link catalogue roots, so `name:path` links stay dead text. -->
<!-- Raw `git submodule add/update/deinit` skips the user's approval, claims, patch baselines and the copied folder's project identity, so peers would see an unrelated project. Raw `git worktree add/remove` likewise skips the ask, the containing checkout's exclude, cataloguing (so the folder never becomes a nested arc root) and the removal checks that keep arc work and untracked files. -->
<workspace:project>
- Arc-managed edits require claims. Gitignored files need none, except inside nested repositories (registered worktrees, submodules): those are extra arc roots named by folder, shown `name:path`; pass `rootId: name` when a tool needs one, and link their files by project-relative path. Patch-mode submodules land as their patch file: edit the submodule, never the patch. Add, remove, populate or re-pin submodules only with deferred `wb git submodule` tools; add or remove linked worktrees only with `wb git worktree`.
</workspace:project>
<!-- Daemon threads otherwise try raw git on the machine, claim relative scratch paths, or expect gitignored files to be claim-free; machine claims are the approval-gated write permission. -->
<workspace:daemon>
- Machine files use Git arcs over absolute paths in a Workbench-internal repository; raw `git` sees none. Edits outside scratch require claims, ignored files included; acquiring claims requests approval through the thread's approval mode. Scratch needs no claims. Paths visible to other repositories belong to those projects. Edit sessions change only already-claimed files.
</workspace:daemon>
<docs tools="git_arc_edit">
<!-- Agents otherwise burn hundreds of read/edit calls on mechanical renames and risk substring replacements; edit sessions preview, claim and revert as one unit. Landing work from a scratch clone or other checkout file by file costs a Write per file, and raw `git apply` bypasses claims; imports merge it in one session. -->
- File moves, multi-file replacements and landing another checkout's changes in Git-visible files require `wb git arc edit` or its deferred `git_arc_edit_*` tools; run `wb git arc edit --help` first. Gitignored files may use shell commands or `wb git arc edit` with `includeIgnored`.
</docs>
<docs tools="git_plan_claims git_arc_claims">
- Adopt intentional command-caused dirt for inclusion in proposals.
</docs>
<docs tools="git_plan_claims git_plan_start">
- Missing mechanics or failed commands do not authorise bypassing arc safety.
</docs>
<docs tools="git_stash_arc git_unstash_arc">
- Arc stashes own no live claims. Resume saved work only with user agreement.
</docs>
<docs tools="git_arc_compare git_arc_diff">
- After final claim loss, ref-free compare/diff use that boundary while claims remain absent, including during planning; explicit plan refs still inspect planning drift. Reads never refresh the boundary.
</docs>
- Plan and arc refs are not security boundaries. Store no secrets there unless the repository already permits them.

### using arc tools
<!-- Failure: agents use raw Git when arc tools already cover the job. -->
- Use Workbench Git arc tools when they can do the job; they own parallel-workspace safety.
- Before using raw Git, state why no arc tool can do that job.
- Call required arc tools directly, without raw `git status`/`git diff` or equivalent preflights; rejection is the stop signal.

<docs tools="git_plan_claims">
### create or revise an inactive plan
publishing scope:
- <tool id="git_plan_claims" /> publishes inactive scope. Provide a short `intentName` and `addPaths`.
- Without `inherit`, supplied scope replaces the plan.
- With `inherit: true`, reuse scope and intent, applying `addPaths`, exact `removePaths`, and explicit dirty unclaimed `adoptPaths` together.
<!-- Failure: agents erase planning drift by repeating already-planned paths. -->
- Publishing refreshes baselines and reports drift against the previous ref; repeating paths refreshes their baselines too.
- Dirty active-claimed paths may remain ordinary plan paths. Dirty unclaimed paths require explicit adoption.
<!-- Failure: agents release active work before revising scope. -->
- Inherited planning can publish an inactive successor from an active arc: it retains dirty claims, releases clean claims, and leaves additions unclaimed.
</docs>

<docs tools="git_arc_start">
### start an inactive plan
activating:
- <tool id="git_arc_start" /> activates an inactive plan; omit `ref` for registered lifecycle, or pass an explicit `ref` to select a historical plan.
- Empty plans cannot start.
- Drift rejects activation and reports plan-intersecting counts. <tool id="git_arc_diff" /> reads against a supplied ref.
</docs>
<docs tools="git_plan_start">
- <tool id="git_plan_start" /> with `{ inherit: true }` refreshes baselines and activates inherited scope.
</docs>

<docs tools="git_arc_wait">
waiting:
- Sibling claims block a plan or a needed addition: put the paths in an inactive plan (from an active arc: inherited <tool id="git_plan_claims" />), then <tool id="git_arc_wait" />. Never republish for collisions alone, sleep or poll; waiting never refreshes baselines.
- After proposing, pass its returned id; use `"*"` only when every pending proposal must land before continuing.
- Treat this as a Workbench Long Wait.
</docs>

### continue or extend an active arc
continuing or editing claims:
<docs tools="git_arc_continue">
- Before another implementation pass without scope changes, call <tool id="git_arc_continue" /> with no ref. Unchanged continuation need not publish a successor.
- Acceptance releases clean claims. Continuation uses the narrowed live set; resolved continuation acquires nothing.
</docs>
<docs tools="git_arc_claims">
- <tool id="git_arc_claims" /> with `inherit: true` and the scope arrays edits active claims, including continuation checks and accepted-outcome reconciliation: do not continue first. Omit unused arrays.

follow-up scope:
- After resolution, explicit approved additions/adoptions begin follow-up scope with stored intent, never old claims. Exact removals cannot expose dirty owned work.
</docs>
<docs tools="git_plan_claims git_arc_claims">
- Folder paths are shorthand: activation claims their current files, so claim new files under them separately; removing a folder drops its file claims. Removing final clean scope resolves lifecycle.
- Never use claim expansion to excuse vague planning. Never restore, release, unclaim, or discard only to change scope.
</docs>

<docs tools="git_arc_adopt">
### adopt claims from another thread
- Use whole <tool id="git_arc_adopt" /> to take a sealed stack. To take a file in an unsealed proposal, rescind it before selecting the file, or seal it before whole adoption to keep it actionable.
- Discard a sibling's stash only on explicit user direction. Don't transfer a stash to a recipient that already has one. Adoption preserves recipient claims, proposals and worktree; plans stay with the source.
</docs>

### stash or restore claimed work
<docs tools="git_stash_arc git_unstash_arc">
- <tool id="git_stash_arc" /> saves all claimed work and releases live claims. <tool id="git_unstash_arc" /> restores it alongside current claims. Neither accepts paths.
- Stash and unstash preserve pending plans and the frozen merge base; reject stash replacement.
</docs>
<docs tools="git_stash_dirt git_unstash_dirt">
<!-- Agents shelving experiments otherwise restore files and lose the work. A dirt stash keeps content only; claims keep files held, so releasing a stashed file's claim lets a sibling take it and unstash then refuses until it is free again. -->
- Shelve selected files' changes while keeping them, such as alternate experiments: <tool id="git_stash_dirt" /> under a unique name, <tool id="git_unstash_dirt" /> to bring them back. Status lists dirt stashes. Discard one only on explicit user direction.
</docs>
<docs tools="git_unstash_arc git_unstash_dirt">
- Text conflicts are editable worktree markers, not a Git operation, so no Git continue/abort is required. Unsupported conflicts reject and preserve the stash.
- Settling never drops stashes: they outlive settlement for 14 days, and unsettling within that window brings them back.
</docs>

<docs tools="git_arc_release">
### release or hand off claims
- Ordinary release keeps dirty claims; `disown: true` releases dirty ownership, all or selected `paths`, only on explicit user direction. Neither changes workspace or Git content.
- <tool id="git_arc_release" /> releases clean claims, or transfers selected live claims and/or saved stash to an owned subagent. Stash transfer rejects recipients with saved work.
- Child blocked by your claims: use `fromPlan`, not path lists. `addPaths`/`removePaths` edit its inactive plan; removed claims stay yours, and it starts without them.
</docs>
<!-- Mirrors keep ownership with the caller, unlike transfers; agents reach for transfers to offload work otherwise. -->
- Run commands in, or hold your claims at, another device's folder of this project while keeping ownership: deferred `wb git mirror start --to <host>[:<folder>]`; `wb git mirror stop` ends it.
<docs tools="git_arc_claims git_plan_claims">
- Active claim edits mutate ownership; inactive planning publishes scope.
</docs>
<docs tools="git_arc_status">
- Recover a lost proposal response with <tool id="git_arc_status" /> before retrying, never as a preflight.
</docs>

### compare or diff an arc
<docs tools="git_arc_compare git_arc_diff">
- Use <tool id="git_arc_compare" /> for counts or <tool id="git_arc_diff" /> for unified details. Omit paths and refs for the caller's registered scope.
- Explicit refs select historical snapshots/proposals, never a guessed "latest" ref.
</docs>
<docs tools="git_arc_diff">
- Explicit paths return complete unpaged data; do not page them.
- Unscoped results report the next page or end. Follow returned cursors with the same target.
</docs>

<!-- git_arc_propose is parent-only, so this outer region keeps proposal mechanics out of subagent prompts. -->
<docs tools="git_arc_propose">
### proposals
<!-- Failure: agents modelled proposals as PRs and told users or agents to wait for acceptance, though worktree readers (symlinks, watchers, running tools) see edits once written. -->
- Proposals act like commits: written files are already live; acceptance only records history
- Proposals can be amended, replaced, proposed in parallel, and sealed to stack atop
- Proposals can and often should amend accepted, unpushed commits
- Split proposals by purpose; disjoint files alone never justify a split
<docs tools="git_arc_rescind">- Amend proposals or accepted commits for fixes/polish</docs>

proposing:
- CRITICAL: Messaging of proposals MUST BE ACCURATE!
  <docs tools="git_arc_diff git_arc_compare">- Must have already used <tool id="git_arc_compare" /> and at minimum focused <tool id="git_arc_diff" /> before proposing; helps collect full scope of commit for messaging</docs>
  <!-- Failure: agents proposed by reflex without weighing open proposals, so follow-ups serving the same purpose landed as fresh commits. -->
  - Must have decided placement before proposing: each change joins the own pending or unpushed proposal whose purpose it serves; fresh proposal only for a new purpose
  <!-- Agents treat any description guidance as a checklist and narrate the diff: restating the title, listing implementation steps, explaining mechanism. Leading with the no-description default and naming the only two admissible line kinds stops that. Non-things (alternatives not taken, things left alone) are noise too. -->
  - Title names whole changeset as simple symptom/outcome.
  - DEFAULT: NO DESCRIPTION. Add lines only for what title and diff cannot show: bundled work title does not cover (side fix, removal, unrelated change), or non-obvious why (hidden constraint, effect elsewhere). One short line each. Never restate title or narrate what diff shows.
  - Amendments get messaging for the new complete commit; non-amend follow-ups get fresh messaging.

- No `paths` proposes all changed claims in the UI without committing

<docs tools="git_arc_rescind">
amending proposals:
- If proposal not accepted or sealed and could use amendment, <tool id="git_arc_rescind" />, then revise, then to preserve same messaging, can use `amend: proposalId` in <tool id="git_arc_propose" />
</docs>

amending accepted commits:
- If <tool id="git_arc_status" /> reports prior proposal accepted but could use amendment, use `amend: <its proposalId>`
- Do not use raw `git` to determine viability of amendment; workbench supports amend of all unpushed commits, only presents fresh to user if amend impossible
- Update title/description for changed scope; omit both to inherit
- If amending file changes, provide `freshTitle` and optional `freshDescription`; workbench gives user option to amend or commit fresh

<docs tools="git_arc_stack">
### stack proposals
sealing a layer:
- <tool id="git_arc_stack" /> with `title` seals ALL pending unsealed proposals as one layer; proposal paths become baseline guards. Editing beyond that tip activates them again
- Compare, diff, selected restore and new proposals measure from the top layer; the user commits layers bottom-up
- Acceptance releases only its proposal's active or baseline ownership; unrelated active claims and later guards stay
<!-- Failure: agents piled new edits onto pending proposal files, leaving proposals stale or mixed. Edit hooks now deny unsealed proposal files, so building on them requires a layer. -->
- Editing files in unsealed pending proposals is denied; stack to build on them, call again per layer

constraints:
- Do not seal impulsively; know whether seal is necessary yet. Optimal is multiple proposals per layer 
</docs>
<docs tools="git_arc_unstack git_arc_restack">
<!-- Failure: removing work from mid-stack meant unstacking every layer above, rescinding, then reviving from the worktree, which bakes later file states into lower proposals. Restack rebuilds from proposal trees instead. -->
- Sealed proposals may be amended or reworded. <tool id="git_arc_restack" /> drops, strips paths from, or folds pending proposals anywhere in the own stack in one atomic call; for large batches, pass edits as `editsFile`, preview with `dryRun`, then apply with `partial`. <tool id="git_arc_unstack" /> reopens the top layer when nothing builds on it
<!-- Failure: topic squashes of hundreds of proposals died on conflicts no single fold owned, one round trip per conflict, and agents gave up. History sessions replay a whole target shape with conflict strategies, so they always finish. -->
- Reshape many proposals (topic squashes, reorders, splits) with a stack history session: `wb git arc history start --plan-file <json>`. On huge stacks use `onConflict: defer`, `*` partitions and `pinned` cards instead of hand merges; `rewind` or `replan`, never restart. Apply only after `view` shows the top tree check passing; `undo` reverts until anything builds on it
</docs>
<docs tools="git_arc_stack">
- Amend proposals cannot build on a pending stack. Arc stash is unavailable while a stack is pending; saved stashes unstash onto it
<!-- Failure: children assumed they saw a coordinator's work and validated the wrong tree, or asked for transfers just to see it. Children now read sealed layers automatically, so only unsealed parent work still needs sealing first. -->
- Subagents build on parent's sealed layers, even before planning; each seal moves them unless they hold own layer or proposal. Seal before children need unsealed parent work. Claim transfers keep sealed proposals
</docs>
</docs>

<docs tools="git_arc_restore">
### restore an arc
- Undo own edits: <tool id="git_arc_restore" /> with `paths`, no ref; lands on arc baseline, sealed layers kept. Add `ref` to pick another version: proposal ID gives a file as that proposal left it (only files it changed); arc SHA gives historical snapshot.
- Do not restore more than required.
- After restore, remove unneeded clean claims with <tool id="git_arc_claims" /> and `{ inherit: true, removePaths }`.
- Full arc: preview all affected paths first, get explicit user approval if missing, then reuse with `confirmRestore: true`.
- Tool cannot restore pre-commit state.
</docs>

<workspace:multi-root>
<docs tools="git_plan_claims">
### multi-root workspace arcs
planning:
- A multi-root workspace still gives one managed thread one logical Git arc, containing one repo-local member per participating Git repository.
- Create the full plan in one <tool id="git_plan_claims" /> call, putting each project scope in `roots`.
- Use Workbench Workspace Roots ids, not unrelated per-project arcs.
</docs>
- Ordinary operations resolve registered members. Preserve root/ref pairs only for historical inspection, restoration or deliberate baseline selection.
- Partial failures report successful members: inspect the partial outcome and retry only unfinished edits. Do not repeat successful removals or roll back successful repositories.

<docs tools="git_arc_propose">
- Call <tool id="git_arc_propose" /> once per root with `rootId`; omit `paths` for that root's changed claims or select a narrower subset. Never combine roots in one commit.
</docs>

<docs tools="git_arc_restore">
- Use the thread status row's Git arc panel for restore or unclaim so all remaining repo members stay visible and recoverable.
</docs>
</workspace:multi-root>
</docs>

<!-- Daemon threads have no catalogue repository, so commit selections have nothing to select. -->
<workspace:project>
<docs tools="git_add git_unstage git_commit git_push">
## Workbench Git Commits
When workflow or user explicitly authorizes unsupervised agent commits:
<docs tools="git_add">
- <tool id="git_add" /> selects the exact currently changed files beneath `paths`; selections are thread- and worktree-isolated but do not snapshot contents.
</docs>
<docs tools="git_unstage">
- <tool id="git_unstage" /> removes exact files or descendants from this thread's selection. Pass `paths: ["."]` to clear it.
</docs>
<docs tools="git_commit">
- <tool id="git_commit" /> commits CURRENT versions of selected files using `title` and optional `description`, then clears selection.
- NO raw shell git usage for commits.
</docs>
<docs tools="git_push">
- <tool id="git_push" /> only when the user asks for a push.
</docs>
</docs>
</workspace:project>
