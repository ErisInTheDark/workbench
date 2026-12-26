# AGENTS.md Editing Guide

AGENTS.md is the universal Workbench base prompt.

Edit this file when you want instructions to apply across all Workbench-created threads, regardless of workflow or selected agent identity.

Good things to put here:

- universal Workbench behavior
- cross-workflow safety or quality expectations
- high-level tool and skill usage defaults that users may customize
- where injected context should appear
- how base instructions should combine with agent identities and workflows

Do not put these here:

- normal-thread approval workflow
- collaborator-only behavior
- subagent-only behavior
- agent personality or voice
- project-specific coding standards
- one user's temporary preference

AGENTS.override.md replaces AGENTS.md when present.

## Relative Imports

Use `<link href="./path/to/file" />` or `<link href="./path/to/file.md" />` to import one Workbench Library Markdown file relative to the containing file.

Use `<link href="./path/to/folder/*" />` to import every direct active Markdown file in deterministic filename order. Globs ignore `.template.md` files.

Imported files can import more files. Every imported file independently prefers adjacent `X.override.md` over `X.md`.

Links inside fenced or inline code are examples and stay literal. Braces never import: `{...}` only ever names a runtime slot.

Imports cannot leave the Workbench Library. Missing files, empty globs, cycles, and leftover retired `{./path}` imports fail assembly with the import chain.

## Runtime Slots

Workbench replaces small runtime values after imports expand. Injected values are opaque and cannot create more imports.

Stock runtime slots:

- `{agent.name}`, `{agent.path}`, `{agent.description}`, and `{agent.prompt}`
- `{subagent.identity}`
- `{workflow.content}`
- `{skills.catalog}`
- `{workspace.roots.list}`
- `{voice.instruction-packs}` (voice-role packs inside resolved AGENTS only)
- caller-supplied workflow values

Unknown slots stay visible so mistakes are easy to notice.

The old composite slots `{agent.definition}`, `{workflow.active}`, `{workbench.rendering}`, `{workbench.tools}`, `{workbench.skills}`, and `{workspace.roots}` are unsupported. Import static policy files and use the small runtime slots instead.

## Common Layout

A typical AGENTS.md should include:

- universal base behavior
- `<link href="./wb/mechanics/*" />`
- agent framing around the `{agent.*}` slots
- `{subagent.identity}`
- workflow framing around `{workflow.content}`

Keep workflow-specific process in workflow files instead of AGENTS.md.

## Control-Flow Selectors

Workbench sources and packs support standalone blocks or inline spans using `<role:agent>` / `<role:voice-to-text>`, `<harness:provider-id>`, `<model:model-id>` / `<model matches="regex">`, `<shell:pwsh>` / `<shell:bash>`, `<workspace:project>` / `<workspace:daemon>` / `<workspace:multi-root>`. Close with the identical tag name, so `</harness:codex>`; an attribute-bearing opener closes with the bare name, so `<model matches="^gpt-">` closes with `</model>`. Roles default to agent; model IDs match exactly, while regex patterns test the model slug without implicit anchors or flags. For all GPT models, use `<model matches="^gpt-">` and `</model>`. `<>`…`</>` joins its variant lines into one inline span; inside it, `<else>`…`</else>` renders only when no earlier sibling selector rendered. Files Workbench renders with runtime slot values (such as `wb/waits/interrupted.md`) can test them with `<if check="sender.type === 'user' && tool !== 'shell_wait'">`…`</if>`: slot names, quoted strings, `===`, `!==`, `&&`, `||`, `!` and parentheses; a slot without a value matches no string, so `<if>` never renders in instruction prefixes. Final-payload filtering removes controls before delivery.

Use `<tool id="git_arc_release" />` for registered Workbench tools in prose. Final-payload filtering renders the provider's callable name. Fenced and inline code examples remain literal.

Wrap text that exists because of specific Workbench tools in `<docs tools="git_stash_arc git_unstash_arc">`…`</docs>`. It renders only when the caller can use at least one listed tool or its `id_*` subtools, through MCP or CLI, including capability-gated tools such as `browse_raw` only while enabled; Stats → Tools charges its tokens evenly to them, splitting a family across its subtools; nested regions charge the innermost. Docs regions also count as selectors inside `<>`.

Use selectors only for role, harness, model, shell, workspace, setting, tool-docs or runtime slot differences. Nested selectors must all match. Keep ordinary policy/mechanics inside role:agent; retain selected agent and workflow for both roles.

Lines inside Markdown code fences are examples, not active selectors.

Malformed selectors preserve ordinary content with a best-effort recovery and write a visible runtime warning. Fix every warning.

## Workbench Collaboration Mode

Workbench may use app-server Plan Mode to enable structured user input. Do not describe that capability mode as a no-edit rule. File modification rules belong to the active workflow, user approval, sandbox permissions, and project instructions.

