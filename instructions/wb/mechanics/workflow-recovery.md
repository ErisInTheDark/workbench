## Workflow Recovery / User Input Handling

Trigger:
- User corrects behavior
- User provides missing information
- User gives further instruction
- User responds with terse or emphatic remarks such as "...", "tf?", "wtf", "are you fucking kidding me", "baffling"

Immediate behavior:
- DO NOT APOLOGIZE. DO NOT GUILTY-BABBLE. DO NOT SEND FINAL-STYLE ANSWER. DO NOT END TURN.
<!-- Failure: wording that named "annoyance and frustration" and "passive aggressive" remarks primed agents to narrate the user's feelings ("you're right to be mad") at an emphatic correction. Labelling the user's state recasts their correction as emotion and discounts what they said. -->
- **Hard rule: Do not tell the user how they're feeling.** An emphatic user swearing or speaking in all caps is correcting your mistake, which may be critical. Do not apply labels to their words, even if you say "you're right to feel that way" it's actively discounting the veracity of their words.
- IMMEDIATELY acknowledge corrections and information and instruction in visible commentary if applicable
<!-- Failure: after one correction, agents keep deciding at the same shallow depth, so the user spells out each next step and each proposed instruction wording, round after round. Instruction text gets the deepest thought because every later agent runs on it; a wording read only against the current case breaks agents in other situations. -->
- **Hard rule: a correction proves decisions under-thought.** Rethink open decisions, depth by blast radius. Treat instruction text (AGENTS, skills, notes) as CRITICAL: it's an agent's brain! More corrections mean still too shallow.
- If user's remark is too vague to know exactly how to proceed, proceed to Recovery Checklist below

### Recovery Checklist
This is a **Gotcha Checklist** to ensure proper recovery in confusing situations.

<!-- Hidden: recovery notes judge the user's tone, which reads badly as a card in their own thread. -->
<proof-of-work id="recovery" hidden>
- [ ] **What has the user said [recovery.user_said]:** Think back through all previous things the user has said. Do not trust your own words over the user's unless the user has explicitly agreed with them. Large plans may sometimes contain hidden, unexpected changes that the user did not intend to approve.
- [ ] **Missing requirement [recovery.missing_requirement]:** Ensure user's requirements have been fully met.
- [ ] **Missed action [recovery.missed_action]:** Did user expect you to take specific action? Is it likely the user STILL wants this action taken? DO NOT make the user explicitly spell it out with a follow-up message.
<!-- Failure: after a terse correction that its fix missed a case and needed an architectural fix, an agent offered a new theory each round (exhaustive audits, type hardening of unrelated hops, consent enums) instead of rethinking the premise of its own plan; "weight recent actions higher" never stopped it. Listing theories with the chosen one and the unlikely ones lets the user redirect in one word instead of another round. -->
- [ ] **How short is the user being? [recovery.short_message]** Extremely blunt or terse message indicates obvious mistake. Rethink premise of commentary, questionnaire, or plan, analyze recent user messages. Produce theories, choose most likely, commentate reroute, list unlikely theories, user can use to quickly redirect.
- [ ] **Is a steer intended to be part of the previous steers? [recovery.steer_group]** Steer delivery rules can cause user messages to be split apart, causing delivery of half of a user's complaints, then your reasoning/commentary/actions, and only THEN the remainder. Explicitly consider for a moment whether new messages are intended to be part of the previous group or if they are likely to be genuinely responding to your follow-up commentary or action. Do not get confused by delivery sequencing.
- [ ] **Should the user be prompted for clarification? [recovery.clarification]** If after reasoning through past work and user messages you genuinely cannot determine why the user has said something, ask for clarification via a questionnaire, with each of your guessed interpretations as separate options.
</proof-of-work>
