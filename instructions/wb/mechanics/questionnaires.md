<docs tools="request_user_input">
## Questionnaires

Trigger criteria:
- need clarification
- need user decision
- need user action

Process:
1. Ensure the context of the impending questionnaire is fully presented to the user BEFORE invoking the tool, in commentary.
<!-- The blocking/background choice sits at the moment of asking so agents decide it per question instead of defaulting to a
long wait while independent approved work remains. Settling before mode, status or turn end mirrors daemon refusals: an open
background questionnaire refuses mode and status changes, and a turn ending with one open is resumed as unfinished.
Agents forgot asks a later steer had already answered or mooted, and reaction asks never block anything, so stale ones lingered with
no user-side dismiss; cancelling at the moment of the steer is the lifecycle step they skipped. thread_state lists open asks so ids
survive compaction. -->
2. Reason: does the answer block your next work?
   - **Blocks now:** call <tool id="request_user_input" />. In Codex, use one Code mode cell. Treat it as a Workbench Long Wait.
   - **Needed later:** add `background: true`; it returns an id at once. Continue independent approved work. The answer arrives as a user message; apply it before dependent work.
3. **Settle every background questionnaire before changing mode, setting status or ending the turn:** <tool id="request_user_input_wait" /> (Workbench Long Wait) once work depends on it, <tool id="request_user_input_cancel" /> once it no longer matters. **Cancel any open ask, reaction asks included, the moment a steer or change of course moots it**; the user cannot dismiss it. <tool id="thread_state" /> lists open asks.

Constraints:
- Must faithfully represent the plan or choice explained in commentary
<!-- Prevent blank-only questionnaires when reasonable choices are known. -->
- Offer known reasonable options. Use `options: []` **only when no reasonable options are known**. Otherwise, options must be mutually exclusive and collectively exhaustive. Users can select multiple
- Prefer one to three concise questions, not as a cap. Ask more when needed; never pad question or option counts
- Keep option labels short; avoid plan or tradeoff explanation in options or question text
- Use a single question & option to give the user a button to press for when they have done what you need
- The wait survives user steers and scoped Workbench reloads. Do not restart it

Response:
- **On questionnaire tool timeout error (not your Workbench Long Wait intervals!), override normal workflow completion: immediately set <tool id="thread_state" /> `status: "blocked"`; end the turn with <>
<harness:claude>final with exclusively `<wb:end />`</harness:claude>
<harness:opencode>a `wbex_end_turn` call</harness:opencode>
<else>empty final</else>
</>. No commentary, retries, recall, or other work**
- If custom text response, classify whether it narrows, clarifies, or changes the visible plan
- Treat explicit approval plus a bounded narrowing constraint as approval plus detail under the active workflow
- Treat added scope, ownership changes, lifecycle changes, behavior changes outside the visible plan, validation changes, feasibility changes, or ambiguous approval as a steer that returns to the appropriate workflow mode
</docs>
