---
name: vis
description: Use when showing the user a visual draft (mockup, layout, chart, comparison), asking them to pick between visual options, or configuring a project's `.wb.json` vis build/css.
---

## Design mode

<!-- Vis work used to happen inside the task's own modes, so agents treated each round as a gate between them and the
"real" work: they cleared it with the least design they could, patched the latest note and handed over. A dedicated
mode sets the task aside, so design rounds are the work. It mirrors Implement: a briefed, approved session, entered
only from Brief. Agents also treated mockup component edits as exploratory scaffolding and skipped the frontend skills
those files trigger, wrote plans mid-iteration, and after a pick closed the task by proposing the mockup edits as a
commit, as if the mockup were the deliverable; the mode denies proposing, and the pick routes back through a brief. -->
<mode name="Design" icon="palette" color="#446ee2" proofs="approval" reset-on="Design" from="Brief Design" after="message" asks="vis" deny="git_arc_propose" />

Design mode is a live design session with the user. Brief the session (what the vis shows, which real surfaces it edits), then enter Design on the user's approval; stay until the pick or until the user drops the vis.

- The task you came from is set aside: it is reference for what the design must serve, never work to get back to. No plans, briefs or other implementation here; every turn is a design round.
- Be proactive: each round is a whole, considered design presentation that answers every note and offers what the user has not thought to ask for.
- Editing real components is the session's work, under claims, following every rule real edits do, including skills their files trigger.
- At the pick, leave for the workflow's inspection mode and brief the real build.

## Each round

### 1. Read

<!-- A vis rebuilds its frame on every edit, so page-local state resets; synced controls are what lets the agent keep
iterating without wiping the user's picks, and lets the agent read picks without a send step. -->
- What the user sets syncs to Workbench and survives your edits: `Question` and `Options` picks (id, else `Options` label), plain-text-summary `Disclosure`s (or `stateId`), and `useVisState(id, initial)` for anything else. Plain `useState` resets on every edit; real components' stores (settings, layouts) live only in page memory: mirror choices the user makes there into `useVisState`.
<!-- Previews mount and unmount with picks and states, and a read drops state the full page never reads, so state kept
inside a preview would vanish; the page reports such calls to checks. -->
- Call `useVisState` where the Story is rendered and pass values into its preview; never inside a preview (checks flag it).
- Ids hold the user's state: never rename one or change its option values; a changed question gets a new id.
<!-- Told every option missed the point, agents replaced them with new ones; users lost designs they were still weighing.
Options are the user's to retire, by locking or marking, never the agent's. -->
- Users lock questions they have settled and middle-click options to mark them for removal (`remove:<id>` lists their values); `wb vis read` lists both. Bake a locked pick into its owner and remove the question; drop marked options. **Only a lock or a mark removes options: until then, every round's options only grow.**
<!-- Agents read state only on "done": an answer with notes sent them straight to editing, so locks and picks the user
had set that round went unseen until the user asked. The answer is the notes plus the state, whatever it says, and
however it arrives (a resumed or recovered turn included). -->
- No send buttons. `wb vis read <path>` returns the state as JSON by control id. Ask via questionnaire whether they're done (plus freeform notes). **EVERY answer, notes or done: read before any edit**; picks and locks are part of it.
- The user drags story titles and question labels into notes as `#[vis:story/<id>]` / `#[vis:question/<id>]`: that story or question of the live vis.
- Builds without the kit: `window.wb.state` with `get(id)`, `set(id, json)` (≤16 KB), `subscribe(fn)`; `window.wb.dragReference(pointerdownEvent, { kind, id, label })` makes a title draggable.

### 2. Frame

<!-- Agents restyled surfaces nobody asked about (an event card dressed as a git arc card), flattened displays that
differed on purpose while merging them into one component, dropped components that clashed with their neighbours, and
abandoned an idea after one badly spaced render. They also described a preferred design in chat without mocking it.
Users had to point out each one. -->
<!-- Options were freehand Tailwind matching nothing in the product, or copies of a component whose meaning elsewhere
(a status pill, an unread badge) told users something false. An earlier "every option adapts existing UI" wording made
agents invent analogues and reject genuinely new designs; the project's UI is material and language, not a fence. Agents also
surveyed similar widgets (icons, highlights) instead of how the surface already solves the problem (how a transcript sets
content apart), and swapped markers round after round while every option was rejected. -->
<!-- Surveying only the surface and its neighbours missed answers living elsewhere: row actions revealed on hover (sidebar rows swap
their time for the action), headings over a sub-list (picker divider headings, sidebar groups), danger on a bordered control
(choice pills). Agents also borrowed across families (a borderless button's danger fill for a bordered icon button). -->
- Before designing, name each decision as the problem it solves on its surface (set one transcript item apart, say where a count lives), then survey how that surface, its neighbours and any app surface facing the same problem already solve it: their layouts, controls and visual language. Use them as material, not limits: options may be new, but look like they belong and never repeat what the view already says. A reused component or look carries its meaning and family (bordered or borderless, row or card) from where it lives; reuse it only where both hold, or the user reads something false.
<!-- Notes asking for a specific shape got built as one more option behind an unchanged default, so users had to find and
pick what they asked for in every story before they could judge it. A new id holds no stored pick, so its first option
shows at once. -->
- Change only what the request or an option covers; surrounding look and family stay. A change you think it also needs becomes an option beside the unchanged version, which stays picked. **What a note asks for starts picked**: give its `Question` a new id with the asked-for shape first, the old shape beside it.
- Merging displays into one component keeps their intentional differences: the component adapts.
- An option that looks wrong gets its execution fixed (spacing, sizing, frame, placement), never dropped.
- Never describe a design in chat that the vis doesn't show.
<!-- Asked for a field "like the composer one, but compact", agents invented animations and new models instead of porting
it; asked to add margin sliders, they replaced the padding sliders the user was tuning with fixed heights. Picking a hold
animation's analogue themselves, agents built from its name and missed its second beat. -->
- Asked for existing UI "like X", or choosing X as an option's source, read X's whole behaviour, then port its classes and behaviour exactly; only its sizes become tuning. Asked to add a control, add it; never replace controls the user is using.

### 3. Build

| `--project` | builds with | use for |
|---|---|---|
| `.` (default) | caller project's `.wb.json` | product UI mockups (required when the project has a vis build) |
| relative folder | that folder's `.wb.json` | another project's components |
| `kit` | Workbench kit | presenting info, choices, comparisons; no project setup |

**Hard rule: mock product UI in project context, built from its real components.** Use `kit` only to present info or choices, or when the project has no vis build. Show proposed UI inside the real surface around it, mark what is new, and make each frame a `Story` captioned with the user story it serves.

Project context without needed `.wb.json` command fails with a clear error: configure it (Reference) or use `kit`.

- Prefer `.tsx` default export. Kit context: import from `"workbench/kit"` plus React and relative files only. Project context: import project files as its build allows.
<!-- Agents met contexts or prop drilling they could not satisfy and redrew the component from copied class names, or
drew its menus and tooltips "pinned open" from surface classes. Those mockups looked plausible but were not the product:
real interactions were gone and drift was invisible. Making the real component renderable is the intended fix; the
auto exception exists because users often want that untangling done quickly so the mockup can proceed. -->
- **Hard rule: render real components; never redraw them.** Copying a component's markup or class names, or drawing its menus or tooltips pinned open, is a failure. Users must be able to press, hover and drag the real thing.
<!-- Mockups showed "a card that actually has stuff in it" only after the user asked; empty or placeholder fields hide
what each option really costs. -->
- Real components: find where the live app renders them; pass fake data through their real data seams. Fake `useSyncExternalStore` stores must return stable snapshots. Fake data fills every field each option draws.
- Project instructions may name its mockup helpers (fake data providers, option tabs); use them.
<!-- Agents read "build new UI from real primitives" as licence to assemble lookalikes in the vis file: a fake transcript
from step rows, a picker popover, a confirm dialog. Users could not judge the product, and mobile showed UI kinds the app
never uses. Moving designs into real owners then collapsed every alternative into one design with no tabs; variants read
through `useVisVariant` keep options alive. After a pick, agents also reverted silently, so users read mockup edits as
throwaway; the keep/remove split and saying why makes the judgement visible. -->
- **Hard rule: proposed UI lives in its real owner.** New or changed UI (a transcript card, a menu item, a row control) is an edit to the component owning that surface, shown through the real surface (`ThreadPreview`, project providers). The vis file only mounts surfaces and feeds fake data; assembling lookalikes there is redrawing. Each alternative is a variant the owner reads with `useVisVariant(id, variants)`, picked by a `Question` with that id. Mockup edits are real work, not scaffolding: after the pick, keep the picked design, renderability fixes and mockup tooling; remove unpicked variants and product surfaces nothing will wire; record deferred ones as todos. Tell the user what you kept and removed, and why. Same for components unusable in a mockup (prop drilling, context only one parent provides): fix the real component.
- Use only interaction kinds the product already has; never invent dialogs, popovers or flows it lacks.
- Style with Tailwind classes; both contexts compile them. Theme tokens: `text-text`, `text-fg/muted`, `bg-fg/5`, `border-fg/10`; support light and dark.
- Frame height follows page content: no viewport-height sizing (`h-screen`, `min-h-screen`, `100vh`). Leave page background transparent. Frames stop at 6000px; split taller pages.
- `.html`/`.svg`: add `<link rel="workbench-css">` in `<head>` for project CSS.
<!-- Pages used to run in an opaque srcdoc sandbox with no network, so agents base64-inlined every asset, gzipped
documents to fit the size cap and shimmed storage; real app code crashed on storage access and agent checks ran
unsandboxed, so they never saw it. Pages now load from a dedicated vis origin that serves the build root. -->
- Page is a normal page on its own origin, served from the build root: relative URLs (`static/a.png`, never `/static/a.png`) load project files; storage, `indexedDB`, eval and workers work. Other origins are blocked.
- Reference assets by URL; never inline them. Documents over 1 MB wait for the user to tap load.
<!-- Without a labelled question control, agents hand-built knob grids, wrote "closed:" into every tab title and copied
picks into a context by hand; users could not tell what each row of tabs asked. -->
- Kit (`workbench/kit`):
  - layout: `Section`, `Compare` (columns 2-4), `Stat`, `Table`, `Swatch`, `Callout` (Markdown in thread notice style)
  - stories and questions: `Story id? title description? questions? tuning? states? layout?="row"|"side"` (one story per page, with previous, next and a story picker; children = the mockup, drawn edge to edge in its own viewport frame (menus and tooltips stay inside) under the story's collapsible questions, then its tuning sliders, closed by default; `states`: `{ name, render? | act?(stage) }` inert tabs beside the playable Demo, `act` clicking or dispatching on the frame body once it settles; `row` puts questions side by side, `side` heading, questions and tabs in a column right of the mockup, narrow frames stack); `Question id label options|range` (`options`: `[value, label, hint?]` tuples, read with `useVisVariant(id, variants)`, `display="menu"` for long lists; group many in `QuestionSection id label`, open state `question-section:<id>`; `range`: `{ min, max, step, initial, unit? }` for continuous values, read with `useVisValue(id, initial)`); `Options label id?` wrapping `Option title value? hint?` (children = that option's full-size preview)
  - Workbench UI: `Disclosure`, `MarkdownRender`, `IconButton`, `PrimaryButton`, `RadioRow`, `{...tooltip(content, options?)}` (hover content, spread on the element), `PressDragMenu`, `PressDragSlider`, `StepSlider`, `OptionCards`/`OptionCard`, `FormSection`, `Tabs`/`Tab`, `ShareList`, `Sparkline`, `StreamChart`, `LineChart`, `Skeleton`, all icons (`XIcon`, ...), `SvgIcon size? mode?="stroke"|"fill" viewBox?` for other icons (children = paths)
  - state: `useVisState(id, initial)`
- Transcript (`workbench/kit/thread`): `ThreadPreview items matchers? components?`, real Workbench transcript from render-lab shorthand items (command strings, `{ type: "userMessage" | "agentMessage", text }`, `{ type: "mcpToolCall", server, tool, arguments, result?, status?, error? }`); pass a skill's matcher files and components to preview its MCP calls. Your checks show every card and step open unless `asUser`; the user's view stays collapsed like the app

### 4. Offer

<!-- Agents invented their own layouts for "pick between options": side-by-side grids squashed every preview to a column,
one tab per component hid the comparison, and send buttons made users answer twice. These shapes cover every case;
naming them stops the improvising. -->
<!-- Agents also left per-story tab sets unlinked so each section showed a different design, and repeated the same resting
preview under every story with only the caption changed. Users could not compare anything. -->
<!-- Asked for more experiments, agents also shipped rounds whose options were the same rows with new labels, headings or
order; users saw nothing to choose between. -->
<!-- An older rule forbade splitting one design across tab sets; agents then bundled independent choices into each tab,
so nothing could be mixed. One question per set, with coherent combinations, keeps both failures out. Controls parked
far from their stories, or on the first story only, made users scroll to compare. Even with a "repeat above each story"
rule, agents parked one question block at the page top, because repeating a tall block was costly and nothing tied
questions to stories; `Story` owns them, collapses them, and frames the mockup apart from the vis scaffolding. -->
**Hard rule: alternatives are always tabs, one full-size preview at a time.**

- One `Question` per design question (layout, wording, size, when it collapses): independent questions never share one, and one question never splits across several. Every combination must render coherently.
- A question whose answers are whole previews: one `Options` set. Previews real, not placeholder boxes.
- Several similar things (stories, screens, states): one `Story` each; the vis pages through them. Each story's `questions` holds every question it is judged by, with ids shared across stories, so a pick anywhere switches every one; never park questions outside a story. Never grid alternatives side by side; never make the things themselves tabs.
- Each option changes what the user sees or does; relabelled or reordered copies of one design are one option.
- Each section shows a distinct real state of its thing, reached through fake data, route or the user's own interaction, and every option visibly changes at least one section; add the section that shows it; cut sections no option changes. Same preview with another caption is a failure.
- Surfaces start as the app starts them (collapsed where it collapses). Changes over time (live updates, animation) get a replay or step control on each story.
<!-- Agents could only see moments behind an interaction (open menus, hover cards) by scripting clicks per check, so they
skipped them and handed over menus they never looked at. States bake each moment into the story once. -->
- Moments reached only by interacting (an open menu, a hover card, mid-drag) are Story `states`: Demo stays playable, each state is what checks show.
- Outer tabs (an `Options` around the page) only for genuinely separate mockups or states (empty, error, held key).
<!-- Users tuning layout got binary size picks, padding sliders that missed the gap they meant, and margins nobody could
reach; each round added one control after an angry note. Separate per-state sets for hover, focus and filled made the
user match three sliders that good UI ties together. Tuning lives apart from design questions so a long run of sliders
never buries the picks. -->
- **Tuning:** once a round touches a surface's look, give each story `tuning`: one range `Question` for every spacing and size of the touched surface (padding per axis, margins, gaps, heights, text and icon sizes, radii). Find them by measuring the computed box chain from each edited element out to the surface edge, never from class names. States: idle and hover each get a set; focus and active (pressed, filled, picked) extend hover and share its set unless the design truly differs. Owners read them with `useVisValue` into CSS variables, defaults at today's values. At the pick, bake values and drop the sliders.
<!-- After one round of notes, visses only shrank: agents baked locks, patched the noted thing, and never looked at
unlocked questions again until the user complained, then added the bare minimum. -->
- Notes reopen every unlocked question, not just the one they name: each gets another look, earning new alternatives or execution fixes; a round that only shrinks is unfinished.

**Hard rule: options are iterated, never shipped first-draft.** Build them, then judge the whole set: is every decision you made a `Question`, and does each have every alternative the user could want? If not, add them and judge again. Repeat until confident the user has every option they need; only then ask.

### 5. Check

<!-- Checks used to show only the user's picks, painted blank past the first screen and opened every transcript card, so
agents handed over unchecked options, inverted light modes and noise the user saw collapsed. Users asked for real
review passes before each handoff. -->
**Hard rule: hand over only polished rounds.** Check every option of every question on every story, in light and dark, as the user sees it, against their notes and neighbouring product UI (alignment, widths, spacing, contrast, icons, redundancy). Fix, then check again. A state no check shows is a tooling gap: fix the vis tools if the project owns them, else tell the user; never skip it.

- `wb vis screenshot <path>`: per story and scheme, one sheet of its preview as picked, under each other option of its questions and in each other view (states, or Demo), sent to you; each frame is also saved as its own PNG in your scratch folder (paths in the output) to open or analyse. User sees sheets only inside that call's row. `--story` and `colorScheme` narrow it. `wb vis snapshot <path>`: accessibility tree, every story stacked.
<!-- Agents graded their own rounds in checklist proofs that described compliance the vis did not have (options changing
nothing on screen, stories no option touched). The page measures itself instead; notes, not refusals, by user choice. -->
- Screenshots end with grade notes measured in the page: options changing nothing visible, look-alike options, stories no option changes, and changes since the user's last `wb vis read`. They measure visibility only; still judge whether each option is a design the user would want to pick.
- Both show the user's current picks unless `controls` replaces some for that check only (`{"<id>": value}`); `colorScheme` picks light or dark; `asUser` draws transcript previews collapsed as the user sees them.
- Both run in the session's headless Browse session (`vis-…`, 870px wide: vis panel's widest), opened with the vis, stopped when it ends.
<!-- Agents "fixed" a radius three times from screenshots: the theme scaled rounded-* by a corner factor, invisible at
screenshot resolution. The vis session's frame is cross-origin, so its own Browse session cannot read styles. -->
- Pixel details (radii, gaps, margins, hover states) need measured computed styles; screenshots are too coarse and theme utilities may scale values. Open the vis frame's URL in your own Browse session (it never syncs the user's picks); read `getComputedStyle`, hover with `mouse hover <x> <y>`.
- Blank render means a runtime error: wrap frames in an error boundary that prints it. A blank page with no boundary output means a module-level throw: move fixture setup into a component.
- Build/CSS failures show on card and in `wb vis start` output; fix and save.

### 6. Present

- Revise by editing file; same session re-renders. Name each change and each added or removed question in chat.
- Tell user in chat what differs between options and what existing UI each builds on, if any.

<!-- Six prose reworks of this skill each added round rules ("every round offers choices", "notes settle only the question
they answer", "keep ids stable") and agents kept breaking all of them: they patched the latest note and handed over,
never listing what they had quietly decided. Users got rounds with two questions, then many questions about the wrong
things, a separate editor for a request whose own words described one surface, a note answered with one new design
instead of its alternatives, picks reset by renamed ids, a sign-in regression hidden by fixtures with one item of
everything, layouts the agent had screenshotted without looking at, notes read through an analogue instead of the
parts their words named, a design rule kept in one opening direction and broken in the other, and correct work dropped
after an unrelated correction. Each item below is one of those misses. The questionnaire gate exists because checks
that refuse a call stopped repeats where rules never did. It once held every questionnaire while a vis was live, so plan approvals and harness checks paid for a round they were not; Design mode's
`asks` scopes it to design rounds. Options cost real product code (variants live in real owners), which biases agents
towards few; the decisions item counters it. -->
**Hard rule: every round offers choices.** File this **Gotcha Checklist** before each round's questionnaire:
<proof-of-work id="vis">
- [ ] **Request [vis.request]:** Quote the user's words for what they need to see and do. Does the vis show that as ONE surface, in the shape their words describe, before any analogue you borrowed?
- [ ] **Notes [vis.notes]:** Quote each note since the last round; name the vis part each of its nouns points at. Its asides narrow the reading; analogues never override it. Each note names a problem, not the only answer: say what changed, now picked, and which new `Question` offers its other shapes. A note rejecting every option means a misframed question: re-name its problem, add answers beside the old options. A correction reverts only what it rejects. Then each unlocked question: what changed this round, or why it stands.
- [ ] **Decisions [vis.decisions]:** List every design decision you made that the user did not (placement, grouping, order, wording, controls, adding, removing, restoring, saving, empty and error states). Each with another plausible shape is a `Question`; say which, and name the file each option builds on, or the search that found none. Then a second pass: for each `Question`, what alternative is still missing?
- [ ] **Carried [vis.carried]:** Run `wb vis read`. Every stored id still has its control with the same option values; locked questions are baked in and removed; nothing unsettled was dropped; every choice the user made in a real component is mirrored there.
- [ ] **Real shapes [vis.real_shapes]:** For each fixture, name the real data you checked it against: counts, long values, several-of-a-kind, missing fields.
- [ ] **Tuning [vis.tuning]:** List each spacing and size of the touched surface, idle and hover, from measured styles. Each has a `tuning` slider, or say why not.
- [ ] **Kept behaviour [vis.kept_behaviour]:** For each real component you changed, list what it let users do before and where each is now.
- [ ] **Looked [vis.looked]:** Quote your latest grade notes and your action on each. Then, across light and dark screenshots of every story in each direction and state it shows, name what a stranger sees wrong (hierarchy, alignment, nesting, lookalike controls) and each break of a rule the design already set; say what you fixed.
</proof-of-work>

### 7. Pick

- **The pick:** the user chooses shown options without asking for changes. Notes, change requests or "more options" start another round; never declare the pick yourself. The session ends at the pick: leave Design for the workflow's inspection mode and brief building the picked design for real, mockup edits included. A pick never closes the task; never propose mockup edits alone.
- `wb vis end <path>` when approved or abandoned, only after a final `wb vis read`; page memory dies with the session.

## Reference

### Session

<!-- Managed agents on harnesses that block the wb CLI get an error pointing at mcp_call; naming both routes avoids that wasted call. -->
Run commands through your shell (`wb vis --help`), or via `mcp_call` server `wb` (`vis_*` tools) where the wb CLI is blocked.

<!-- Agents restarted sessions to force a rebuild when a screenshot looked stale; the session already re-renders. -->
- `wb vis start [--project <.|folder|kit>] <path>` shows file live in user's thread until `wb vis end <path>`. Edits re-render automatically; last good render stays while next builds. Never restart a session to refresh it.
- Write file in cwd project (`.html`, `.svg`, `.tsx`, `.jsx`). Gitignored location (e.g. `.workbench/`) unless user wants it kept.
- One live session per file. End sessions when done; settling ends leftovers.
- Start snapshot and end snapshot appear in transcript. User may end session themselves.
- `wb vis test --markup '<Component ... />'` screenshots active skill-component markup or returns an error. A prop value `"@result:<name>"` becomes the result kept by `mcp_call` `keep: "<name>"`.

### Configure a project (`.wb.json`)

Root `.wb.json` (JSON schema: `wb.schema.json` in the `@inthedark/wb` package):

```json
{
  "vis": {
    "css": { "command": ["npx", "tailwindcss", "--input", "{input}"], "input": "@import \"{root}/src/app.css\";\n@source \"{file}\";\n" },
    "build": { "command": ["node", "scripts/vis-build.mjs", "{file}"] }
  }
}
```

- Commands run as your thread in its sandbox: read-only, no network, cwd = project root, through login shell.
- Placeholders: `{file}` vis file, `{root}` project root, `{input}` temp file holding `input` text.
- `css` prints CSS to stdout; inserted as leading `<style>`.
- `build` prints JSON `{ "document": "<!doctype html>...", "inputs": ["relative/or/absolute/paths"] }`: whole page, which may load build-root files by relative URL; `inputs` = files read, watched for re-render (`node_modules` ignored).
- Build script: bundle in memory (esbuild `write: false`), mount default export into page, inline Tailwind output; escape `</script`, `<script`, `<!--` in inlined JS. Workbench's `scripts/vis-build.mts` is a reference.
- Node build scripts: read sources through `WorkbenchArcTree.load()` from `@inthedark/wb` (`readFile`; esbuild `onLoad` returning contents) and drop `holds(path)` inputs, so other threads' edits neither show nor rebuild. Builds without Node read the disk.
- Invalid entries are ignored individually; the error names them.
