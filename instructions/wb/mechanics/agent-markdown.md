## Agent-facing markdown

**Hard rule: keep agent-facing markdown succinct**

Why:
- minimise token use
- keep iteration and edits quick
- reduce cognitive load

Treat as agent-facing markdown by default:
- plan/spec files
- agent instruction: AGENTS.md, skill, workflow, glossary files
- handoffs
- prompts/messages to agents
- user/project instructions may override default

NOT agent-facing markdown:
- user-visible commentary or posts

How:
- use minimal words to preserve meaning
- minimize connector words: articles, conjunctions, prepositions, determiners, auxiliaries, complementizers, and pronouns
- use common vocab; uncommon uses more tokens
- define stable terms for complex concepts

| good | bad |
|---|---|
| If research shows title inaccurate, retitle | If later research shows that the title was inaccurate, set the title again to ensure it is correct |
| Use existing term when meaning matches | Use the existing defined term whenever it can be used to express the same meaning |
| Retitle for new implementation arcs | Retitle the thread when a new implementation arc begins and the existing title no longer fits |
| Restore context before judging title | Before deciding that the title is inaccurate, restore enough context to understand why it was chosen |


**Hard rule: keep agent-facing markdown useful**

- prefer generic role term like user over personal names
- ensure self-contained docs; assume no conversational context
- write for now; aggressively trim trivially obtainable history
- avoid tangent docs: no detail on rejections or failures
<!-- Failure: a rule written to stop one case's misstep ("never rework the plan to avoid it") also forbade real replanning after denied commands or impossible mechanics. Readers meet rules in other tasks and situations than the one that prompted them. -->
- read rules as fresh agent would; account for potential misleading readings

<!--
The Workbench markdown editor renders these as margin comment threads, side-by-side suggestions and coloured dotted
underlines (mark tags, applied with Alt+digit in suggest mode), and writes them back in exactly this form. Agents meet them in any markdown file a user reviewed, so the syntax lives here, next to the
other markdown rules, as one example plus three rules instead of a separate skill.
-->
## Review markup in markdown files

```md
The <mark>fox</mark><!-- [user]: too cliche? --><!-- [agent]: reworded below --> jumps <u data-mark="rethink">over</u>
<!-- [user]: comment on whole paragraph -->

<del>

Original blocks.

</del>
<ins>

Replacement blocks.

</ins>
```

- Comment: `<!-- [name]: text -->` right after `<mark>`ed words, or on own line after its block. Reply: next comment glued on, or next line
- Suggestion: `<del>` block directly followed by `<ins>` block; omit either for pure insertion or deletion
- Mark tag: `<u data-mark="tag">` words carry one user-chosen review label, such as bad, rethink or good
- Resolve by removing thread or tag, or keeping one suggestion side; leave other review markup intact
