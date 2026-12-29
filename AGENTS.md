## Task orientation (required)

1. Search (not read) `docs/GLOSSARY.md` for vague terminology the user gives that could have project meaning. Search the glossary for any potentially project-specific words or locations whenever they appear in new user messages.
2. Before diagnosing, planning or editing project behaviour or architecture, read all files that seem relevant under `docs/invariants/`. Claims about intended behaviour must cite them.
3. If finding a term, invariant, or code takes more than one search, consider proposing a durable instruction or code improvement.
4. Propose only succinct, truly durable and useful glossary terms and invariants; you needing them does not mean many agents will need them. Show exact proposed text prominently. Do not add headings or prose.

| dir | project |
| --- | --- |
| /package | npm package: installer entrypoint, cli entrypoint, dotenv package replacement supporting wb-stored secrets |
| /daemon/host | wake service |
| /daemon/server | workbench harness |
| /daemon/voice | rust vtt service |
| /daemon/repo | go vfs service |
| /daemon/relay | go sandbox loopback relay (linux) |
| /daemon/launcher | go wb launcher (windows/linux); argv-exact daemon dispatch, endpoint discovery |
| /integration | integrations in third party software |
| /instructions | instructions for agents, copied into the user's `~/.workbench` folder whenever read |
| /app/server | server for frontend app. orchestrates daemons, batches requests |
| /app/client | frontend SPA. thin as possible |
| /app/tray | system tray application for the frontend app (rust/tauri) |
| /shared | shared stuff between the projects |
| /shared/network/native | go tailscale integration |
| /test | test runner |
| /scripts | stuff used by package scripts, installation |
| /docs | glossary and invariants ONLY |
| /.workbench/logs | daemon & app logs. newest `workbench-daemon-*.log` is live; listings show it stale (often 0B), read it anyway. NEVER use host logs |

## Updating Instructions

In this project, "update instructions" means update Markdown sources under `instructions/`. The user will explicitly name "the root AGENTS.md" or a particular skill when intending those.

CRITICAL INSTRUCTION EDITING RULES:
- Edit Workbench-owned prompt and workflow Markdown under `instructions/`, not generated Workbench-library files. Confirm the source-to-generated path before planning
- Command definition tool and parameter descriptions reach agents too: say each fact ONCE; definitions own what a tool does, Markdown owns when to use it
- "Strengthening" instructions does not mean more words!!!!! It means making the existing words more clear and EMPHASISED.
- When adding new rules, however small, think deeply about where they belong and how to bake them into the existing text; reread the result whole. ALWAYS aim for clearer rules overall expressed in fewer words. Be VERY careful not to remove or weaken existing rules unless that's the intent. DO NOT JUST BLINDLY INSERT. EXPLAIN WHY YOUR SHAPE IS BEST.
- HTML comments are stripped from emitted instructions and this AGENTS.md; they add no runtime instruction tokens. Use comments freely for detailed rationale about agent failure patterns and why rules prevent them. Do not detail specific incidents. Preserve useful existing context; do not shorten comments to save instruction tokens. Count emitted instruction tokens before and after edits.

## Other edit requirements
- Add and maintain start-of-file manifest comments — list every export with a succinct one-line purpose, to improve discoverability. Do not include a list of generic keywords. Proactively fix nonconforming manifests in files you edit
- DO NOT EDIT README
- Changes must be reload-capable. When a scoped reload or full restart will be needed, prominently tell the user which; must be confident about what reloads will be required, REQUIRED inspection step. Reloads and restarts are user-owned. Never include a permission request for them in agent work or plans; DO NOT run them unless requested

## Commands and Permission Boundaries

### Client building
workbench automatically compiles client typescript+tailwind (no reload necessary!), but does not publish them to existing tabs via HMR. when using /browse you must refresh the page in order to see your changes

### Vis mockups
`app/client/components/vis-kit`: `Story` (caption, collapsible questions, mockup stage) and `Question` for design questions real components read via `useVisVariant`, `Options`/`Option` for preview tabs, `useVisState`; wrap real components in `VisProviders` with a `VisWorld` of fake devices, folders and git facts. Extend `vis-world.ts` until its "not modelled" strip is empty

### Allowed Validation
do not apply timeouts for validation command runs! they own their own timeouts
<!-- Agents read "or propose the fix" as permission to file feedback instead of fixing, and treated scenario output that overflowed tool limits as outside "test output", so they redirected it to a file. Naming every validation command, "oversized", and in-task ownership closes both routes. -->
**READ VALIDATION OUTPUT RAW.** never pipe, grep, `Select-String`, `Select-Object`, head/tail, truncate or redirect any validation command's output. noisy, oversized, slow or timing-out output is a defect in your current task: fix its source before continuing; no brief or approval needed. feedback and todos are not fixes. DO NOT FILTER OUTPUT; FIX OUTPUT

1. `pnpm typecheck [--app] [--cli] [--daemon] [--host] [--package] [--shared] [--test]`; no flags checks all
`pnpm lint [<path>...]` lints with dxlint (exit 1 = errors); `pnpm lint --fix` applies fixes, claiming what it writes

2. tests:
`pnpm test` tests full suite scoped to claims (run this first!)
`pnpm test -- [<file>...]` tests only the specified files (useful for targeted retests)
<!-- Agents edited sidecar Go sources, ran only the tests, and left `bin/` stale: the host verifies each sidecar's source hash against its manifest and refuses to start network, relay or repo on drift, taking Workbench down. `wb dirt` lists these rebuilds, but agents often skip it. -->
`pnpm test:<network|relay|repo|launcher> [--go <binary>]` runs that go sidecar's tests; `pnpm build:<same>` republishes its `bin/`. changing non-test `.go`/`go.mod`/`go.sum` in `shared/network/native`, `daemon/relay`, `daemon/repo` or `daemon/launcher` REQUIRES BOTH, build in the same change, `bin/` proposed with the source: stale `bin/` STOPS WORKBENCH STARTING (launcher silently runs the old build). both need outside-sandbox runs (Go downloads modules)

3. expensive scenario tests if necessary:
note: the following two scenario tests take a LONG time, and should be used for FINAL validation
`pnpm test:lifecycle` runs a clone of the full app, testing schema migration; do not use if you have not changed the db!
`pnpm test:thread --<provider>=<paid|fake> [...--<provider>=<paid|fake>] [--compaction=warm|cold]` (eg `pnpm test:thread --codex=fake --opencode=paid`) runs clones of the full app, testing with paid or emulated provider turns, only use paid when the user asks for it! `--compaction=cold` makes its manual compaction recover on a cold cache instead of writing a handoff; run both when changing compaction. `--antigravity=fake` (fake only) runs the real pinned agy offline against the fake model in the caller's own process, not the daemon's: run it inside the sandbox, never outside, with Antigravity installed from Settings; it refuses to start with internet
<!-- Google suspends Antigravity accounts by opaque automated enforcement, with one appeal and weeks of review; users of unmodified `agy acp` clients have been caught. Workbench's defence is staying inside what Google's agy docs permit and what t3code's Antigravity integration already ships. An agent probing agy by hand, or "just trying" a new ACP method, flag or env var, spends the user's account on an experiment. -->
**HARD RULE: never run `agy` (Antigravity) yourself**, in any form or sandbox; a wrong call can get the user's Google account suspended. Only Workbench's antigravity provider and `pnpm test:thread --antigravity=fake` start it. Never add an ACP method, capability, `_meta` key, `agy` subcommand, flag or environment variable reaching agy unless Google's agy docs or t3code's Antigravity path uses it; record that source in `ACP_SEAMS`/`AGY_CLI_SEAMS` (`daemon/server/providers/antigravity/acp-protocol.ts`).
`pnpm test:install` runs the real wb installer in a sandboxed home/VP_HOME with pretend host actions; use when changing `package/` installer or setup code
`pnpm test:daemons` runs two isolated daemons behind one app with fake model turns, testing cross-daemon agent networking end to end; use when changing relays, network grants or cross-daemon subagents
`pnpm test:claude-account` runs the pinned Claude with your real login and a locally stubbed model, proving the account email stays out of prompts while models and usage survive; MUST run whenever the Claude provider or its SDK pin changes

also available:
`cargo test --manifest-path ..\tray\Cargo.toml`
`cargo build --release --manifest-path ..\tray\Cargo.toml`

### Other available wb cli useful for workbench dev

- `wb dirt [--claimed | --owns <scope> | -- <path>...]` lists reload scopes the workspace, your claims or given files need; `--owns` lists a scope's files
- `wb ports` (shell only; no MCP tool) lists active Workbench listeners by port, domain, and protocol
- `wb transcript` read-only search and inspection of stored canonical transcripts, INCLUDING tool calls. less token efficient than thread recall, but thread recall is narrative-only
- `wb stats` diagnostics for claim, feedback, and tool-usage
- `wb debug socket` inspection of recent daemon/app WebSocket frames and exact payloads
- `wb debug cpu` profiles the live daemon in-process; use it, never attach an external inspector

## Scheduled cleanups

Items wait until their trigger: a date (compare env date) or a condition (compare env platform). Once due, remind user once per thread; never start them unprompted. Delete an item when done. New dated items must expire in code on their date (legacy paths check the clock and stop working), so removal needs no question first.

- first agent running on linux: rebuild `app/tray/bin/linux-x64/workbench-tray` with `pnpm build:tray`; it predates the tray's node crash restart, panic log and `--recover`. Windows cannot cross-build it (needs a GTK/WebKitGTK sysroot).
- 2026-12-13: drop de-harness transition compat; first ask whether every daemon and app runs thread-keyed identity. Code: `addLegacyProviders`, `legacyThreadProvider`, `withLegacyDisplayKeys`, `fromLegacyThreadIdentity`, `withoutLegacyProvider`, `fromLegacyThreadMemberRef`, `LEGACY_THREAD_DISPLAY_KEY`, package `daemonGitArcIdentity` harness. Keep `git-arc-failures` legacy receipt reads: transcripts persist.
- 2026-12-16: delete legacy git arc storage paths; first ask whether every daemon has cut over to the state tree. Code: `gitArcStateEnabled()` legacy branches (registry blob, real thread-ref listings, `commit-rewrites` blob), `WORKBENCH_GIT_ARC_STATE=0`, legacy-forced tests and fixtures. Keep `GitArcStateConversion`, its legacy readers and `withLegacyGitArcStorage`: untouched repositories still convert on first touch.
- 2027-01-05: delete legacy workflow settings conversion; first ask whether threads never read since stored settings landed may lose their process documents and guards (they then read as none). Code: `WorkbenchWorkflowLedgerRepository.readLegacySettings`, `readLegacyWorkflowSettings` request, `readThreadStateSettings`, the `seed` store command and its call in `WorkbenchThreadWorkflowSettings`.
- 2027-01-25: delete the `feedback.accumulated` event alias; it stops resolving on this date by itself, so ask nothing first. Code: the feedback source's `formerNames` entry (with no other entries, `WorkbenchEventFormerName`, `formerNames` and `WorkbenchEventSources` former-name lookup and its test) and the client `"feedback.accumulated"` display key.
- 2027-06-23: drop the subagent lock-to-forwarded compat; first ask whether every daemon and app runs forwarding. Code: `fromLegacySidebarEntry`'s `pinned` read, `fromLegacyLockRequest` (`pin/set`), and `RemoteChildRow`'s wire field `pinned` (rename to `forwarded` on both sides at once). Keep the stored column name `pinned`.
