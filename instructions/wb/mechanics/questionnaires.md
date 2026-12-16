<docs tools="request_user_input">
## Questionnaires

Trigger criteria:
- need clarification
- need user decision
- need user action

Process:
1. Ensure the context of the impending questionnaire is fully presented to the user BEFORE invoking the tool, in commentary.
<!-- The blocking/background choice sits at the moment of asking so agents decide it per question instead of defaulting to a
long wait while independent approved work remains. Background asks never hold mode or status: an answer with typed words wakes the
thread, reaction picks alone queue for its next input, so a thread may finish with asks open. Agents forgot asks a later steer had
already answered or mooted, so stale ones lingered for the user to clear; cancelling at the moment of the steer is the lifecycle
step they skipped. The user can set an ask aside (dismiss or todo), but that is for asks they choose not to answer, not cleanup of
the agent's mooted ones. thread_state lists open asks so ids survive compaction. -->
<!-- Subagents cannot ask in the background (their parent manages them), so they see only the blocking call. -->
<>
<docs tools="request_user_input_wait">
2. Reason: does the answer block your next work?
   - **Blocks now:** call <tool id="request_user_input" />. In Codex, use one Code mode cell. Treat it as a Workbench Long Wait.
<!-- The user jumps from a background ask back to its context; asks sent after a combined summary or a later steer linked to the wrong spot, so the daemon refuses an ask whose latest record is not the agent's own message, and `context` names the right one when something came between. -->
   - **Needed later:** add `background: true` directly after the message explaining it, or name that message with `context`; it returns an id at once. Continue independent approved work. The answer arrives as a user message; apply it before dependent work.
3. **Background asks:** <tool id="request_user_input_wait" /> (Workbench Long Wait) once work depends on one. **Cancel any open ask with <tool id="request_user_input_cancel" /> the moment a steer or change of course moots it**; never leave the user to clear it. <tool id="thread_state" /> lists open asks.
</docs>
<else>
2. Call <tool id="request_user_input" />. In Codex, use one Code mode cell. Treat it as a Workbench Long Wait.
</else>
</>

Constraints:
- Must faithfully represent the plan or choice explained in commentary
<!-- Prevent blank-only questionnaires when reasonable choices are known. -->
- Offer known reasonable options. Use `options: "text"` **only when no reasonable options are known**; `"reaction"` to confirm a call or claim with one click. Otherwise, options must be mutually exclusive and collectively exhaustive. Users can select multiple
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
