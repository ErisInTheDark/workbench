/*
 * Exports:
 * - ProviderBoundaryToolNames: provider-native names for shared Workbench capabilities.
 * - PROVIDER_SEARCH_PROOF/PROVIDER_SEARCH_PROOF_FILE: isolated project fixture read through WB search.
 * - PROVIDER_SHELL_PROOF_FILE: isolated project file written through the provider shell boundary.
 * - SCENARIO_NAMES/SCENARIO_READ: the candidates every top-level thread_state call names itself from, and a read carrying them.
 * - SCENARIO_COMPLETION/SCENARIO_SUBAGENT_COMPLETION: thread_state arguments that complete a top-level or subagent default-workflow task.
 * - SCENARIO_IMPLEMENT: thread_state steps entering implementation for scripted file edits.
 * - fakeCodexTool: script a Workbench tool through Codex code mode.
 * - fakeOpenCodeTool: script a Workbench tool through OpenCode's execute tool.
 * - fakeOpenCodeDirectTool: script a non-code-mode tool through OpenCode's wbex namespace.
 * - fakeCompletedTurn: the shortest scripted turn each provider accepts as completed.
 * - fakeCompactionTurn: a scripted hidden compaction turn that leaves one handoff note.
 * - createProviderBoundaryJourney: build one ordered behavioural journey for every real provider, including agent-driven compaction
 *   between turns and inside a live turn.
 */
import { WORKBENCH_TURN_END_MARKER } from "../../shared/workbench/thread/thread-turn-end-marker";
import { CLAUDE_COMMENTARY_HINT } from "../../daemon/server/providers/claude/ClaudeCommentaryNudge";
import type { FakeThreadAction } from "./FakeThreadModelServer";

export const PROVIDER_SEARCH_PROOF = "workbench-provider-search-proof";
export const PROVIDER_SEARCH_PROOF_FILE = ".workbench-provider-search-proof";
export const PROVIDER_SHELL_PROOF_FILE = ".workbench-provider-shell-proof";
/**
 * A top-level thread names itself on its first thread_state call, and listing its name again is accepted, so every top-level
 * call carries these. Enough for every top-level thread one scenario daemon holds unsettled; subagents never pass them.
 */
export const SCENARIO_NAMES = Array.from({ length: 64 }, (_, index) => `agent-${index + 1}`);
/** A top-level thread_state read. */
export const SCENARIO_READ = { names: SCENARIO_NAMES };
/** The default workflow completes only alongside Review, which needs its checklist resolved. */
export const SCENARIO_SUBAGENT_COMPLETION = {
  notApplicable: [
    "review.request_coverage", "review.actual_behavior", "review.preserved_behavior", "review.validation_strength", "review.completion_accuracy",
  ],
  mode: "Review",
  status: "completed",
};
export const SCENARIO_COMPLETION = { ...SCENARIO_SUBAGENT_COMPLETION, names: SCENARIO_NAMES };
/** Threads start under Inspect's rules, so scripted edits first pass Brief and Implement with every item not applicable; Implement also needs a message sent after entering Brief. */
export const SCENARIO_IMPLEMENT = [
  {
    notApplicable: [
      "plan.requested_result", "plan.useful_result", "plan.existing_behavior", "plan.executable_path", "plan.failure_cases",
      "plan.competing_explanations", "plan.verification", "plan.dead_code",
      "quality.think_wider", "quality.avoid_tiny_patching", "quality.code_is_not_sacred", "quality.comments", "quality.refactor",
      "quality.nearby_smells", "quality.boil_the_ocean", "quality.push_back", "quality.local_preference", "quality.dedupe",
      "quality.migration", "quality.complexity", "quality.lifecycle", "quality.mirror_state", "quality.external_weirdness",
      "quality.compiler_safety",
    ],
    mode: "Brief",
    names: SCENARIO_NAMES,
  },
  { notApplicable: ["approval.user_approved"], mode: "Implement" },
];

export interface ProviderBoundaryToolNames {
  search: string;
  shell: string;
  taskGet: string;
  taskComplete: string;
  questionnaire: string;
}

export function fakeCodexTool(name: string, args: Record<string, unknown>, textValue?: string): FakeThreadAction {
  return {
    ...(textValue === undefined ? {} : { text: textValue }),
    tool: {
      nameSuffix: "exec",
      input: `// @exec: {"yield_time_ms": 1500000}\n`
        + `const result = await tools.mcp__wb__${name}(${JSON.stringify(args)});\n`
        + `if (result.isError || (result.structuredContent?.exitCode !== undefined && result.structuredContent.exitCode !== 0)) throw new Error("Workbench scenario tool failed");\n`
        + `for (const item of result.content ?? []) if (item.type === "text") text(item.text);`,
    },
  };
}

export function fakeOpenCodeTool(name: string, args: Record<string, unknown>, textValue?: string): FakeThreadAction {
  return {
    ...(textValue === undefined ? {} : { text: textValue }),
    tool: {
      nameSuffix: "execute",
      arguments: {
        code: `return await tools.wb.${name}(${JSON.stringify(args)});`,
      },
    },
  };
}

/** Non-code-mode wb tools are direct OpenCode tools under the `wbex` namespace, outside `execute`. */
export function fakeOpenCodeDirectTool(name: string, args: Record<string, unknown>, textValue?: string): FakeThreadAction {
  return { ...(textValue === undefined ? {} : { text: textValue }), tool: { nameSuffix: `wbex_${name}`, arguments: args } };
}

type Provider = "codex" | "opencode" | "claude";

/** The shortest scripted turn each provider accepts as completed, quoting `proof`. */
export function fakeCompletedTurn(provider: Provider, proof: string): FakeThreadAction[] {
  if (provider === "codex") return [{ tool: { nameSuffix: "thread_state", arguments: SCENARIO_COMPLETION } }, { text: proof }];
  // OpenCode samples again after the completion tool's result; an empty answer ends its loop, as in the shared final turn.
  if (provider === "opencode") return [fakeOpenCodeDirectTool("thread_state", SCENARIO_COMPLETION, proof), { text: "" }];
  return [
    { text: proof, tool: { nameSuffix: "thread_state", arguments: SCENARIO_COMPLETION } },
    { text: "Done.", bare: true },
    { text: WORKBENCH_TURN_END_MARKER, bare: true, requiredPromptText: [CLAUDE_COMMENTARY_HINT] },
  ];
}

/** A hidden compaction turn: start compacting, leave one handoff note, then end the turn, which completes the compaction. */
export function fakeCompactionTurn(provider: Provider, noteProof: string): FakeThreadAction[] {
  const mcp = (tool: string, args: Record<string, unknown>) => {
    const call = { server: "wb", tool, arguments: args };
    return provider === "codex" ? fakeCodexTool("mcp_call", call)
      : provider === "opencode" ? fakeOpenCodeTool("mcp_call", call) : { tool: { nameSuffix: "mcp_call", arguments: call } };
  };
  return [
    mcp("compaction_start", {}),
    mcp("compaction_note", { text: noteProof }),
    provider === "claude" ? { text: WORKBENCH_TURN_END_MARKER, bare: true } : { text: provider === "codex" ? noteProof : "" },
  ];
}

export function createProviderBoundaryJourney(
  provider: "codex" | "opencode" | "claude",
  tools: ProviderBoundaryToolNames,
  holdCommand: (proof: string) => string,
  shellProofFile = PROVIDER_SHELL_PROOF_FILE,
) {
  const compactedCompletion = {
    ...SCENARIO_COMPLETION,
    proofs: {
      "compaction.narrative": "The fresh session received the scripted handoff and continues this fixed provider journey.",
      "compaction.process_documents": "This isolated scenario has no registered process documents.",
    },
  };
  const question = (id: string) => ({
    questions: [{
      header: "scenario", id, question: `Scenario ${id}?`,
      options: [{ label: "continue", description: "Continue the scenario." }],
    }],
  });
  const ask = (id: string) => `Call ${tools.questionnaire} with exactly ${JSON.stringify(question(id))}. Wait for the answer on that same tool call.`;
  const hold = (proof: string) => [
    `Call ${tools.shell} with command \`${holdCommand(proof)}\`.`,
    "This tool waits for the scenario to release it. Do not replace, skip, or background it.",
  ].join(" ");
  const call = (nameSuffix: string, args: Record<string, unknown>, text?: string): FakeThreadAction =>
    provider === "codex"
      ? nameSuffix === "thread_state"
        ? { ...(text === undefined ? {} : { text }), tool: { nameSuffix, arguments: args } }
        : fakeCodexTool(nameSuffix, args, text)
      : provider === "opencode"
        ? nameSuffix === "thread_state" ? fakeOpenCodeDirectTool(nameSuffix, args, text) : fakeOpenCodeTool(nameSuffix, args, text)
        : { ...(text === undefined ? {} : { text }), tool: { nameSuffix, arguments: args } };
  const endTurn = (proof: string): FakeThreadAction => provider === "claude" ? { text: WORKBENCH_TURN_END_MARKER, bare: true }
    : { text: provider === "codex" ? proof : "" };
  return {
    ask,
    fake: {
      active: (prefixProof: string, activeProof: string, steerProof: string, liveProof: string): FakeThreadAction[] => [
        call("shell", { command: holdCommand(activeProof) }, prefixProof),
        call("request_user_input", question("live-answer"), steerProof),
        call("request_user_input", question("held-answer"), liveProof),
      ],
      held: (prefixProof: string, heldProof: string): FakeThreadAction[] => [
        call("request_user_input", question("dismiss-preserved"), `${heldProof} ${prefixProof}`),
      ],
      stop: (proof: string): FakeThreadAction[] => [call("shell", { command: holdCommand(proof) })],
      compaction: (noteProof: string): FakeThreadAction[] => fakeCompactionTurn(provider, noteProof),
      /** On a cold cache: read the thread's own tool items back, then end the turn, which completes the recovery. */
      recovery: (): FakeThreadAction[] => [
        call("mcp_call", { server: "wb", tool: "transcript_read", arguments: { kinds: ["tool"] } }),
        endTurn("recovered"),
      ],
      /**
       * The same inside a user's turn, finished by the agent as real agents do. Workbench ends that turn and continues on the
       * fresh session, where the work completes its task so Workbench does not wake the agent to finish it.
       */
      liveCompaction: (noteProof: string): FakeThreadAction[] => [
        call("mcp_call", { server: "wb", tool: "compaction_start", arguments: {} }),
        call("mcp_call", { server: "wb", tool: "compaction_note", arguments: { text: noteProof } }),
        { ...call("mcp_call", { server: "wb", tool: "compaction_finish", arguments: {} }), endsTurn: true },
        call("thread_state", compactedCompletion),
        call("thread_state", { mode: "Inspect" }),
        endTurn(noteProof),
      ],
      final: (prefixProof: string, finalProof: string, title: string, completionProof: string): FakeThreadAction[] => [
        ...(provider === "codex" ? [] : [call("shell", {
          command: `node -e "require('fs').writeFileSync('${shellProofFile}-approved','${finalProof}')"`,
          outside_sandbox: true,
        })]),
        // Claude's plain text earns a hint after its tool batch and at a prose stop, which continues the turn once.
        provider === "claude" ? { ...call("thread_state", SCENARIO_READ), text: "Checking the task.", bare: true } : call("thread_state", SCENARIO_READ),
        {
          ...call("rg", { args: ["-n", PROVIDER_SEARCH_PROOF, PROVIDER_SEARCH_PROOF_FILE] }),
          ...(provider === "claude" ? { requiredPromptText: [CLAUDE_COMMENTARY_HINT] } : {}),
        },
        call("shell", { command: `node -e "require('fs').writeFileSync('${shellProofFile}','${finalProof}')"` }),
        call("thread_state", compactedCompletion, provider !== "codex" ? `${finalProof} ${prefixProof} ${title}` : undefined),
        // Review denies shell; leaving it keeps the completed status for the turn's end.
        call("thread_state", { mode: "Inspect" }),
        call("shell", { command: holdCommand(completionProof) }),
        ...(provider === "claude" ? [
          { text: "Done.", bare: true },
          { text: WORKBENCH_TURN_END_MARKER, bare: true, requiredPromptText: [CLAUDE_COMMENTARY_HINT] },
        ] : [{ text: provider === "codex" ? `${finalProof} ${prefixProof} ${title}` : "" }]),
      ],
    },
    active: (prefixProof: string, activeProof: string) => [
      "Authorised Workbench provider scenario. Follow exactly, in order. Do not finish early.",
      `1. Report the project-instruction proof "${prefixProof}" in commentary.`,
      `2. ${hold(activeProof)}`,
      "3. After the tool returns, report the proof from the newest user steer in commentary.",
      `4. ${ask("live-answer")}`,
      "5. Quote the answer exactly in commentary.",
      `6. ${ask("held-answer")}`,
      "7. Wait. Do not create more questions or finish while waiting.",
    ].join("\n"),
    // Claude Code holds slash-led queued input until the turn ends unless Workbench marks it client-composed.
    steer: (proof: string) => `${provider === "claude" ? "/auto " : ""}`
      + `After the current sleep, quote "${proof}" exactly in commentary, then continue the numbered steps.`,
    heldContinuation: (prefixProof: string) => [
      "Authorised scenario continuation. Follow exactly, in order.",
      `1. Quote the answer and project-instruction proof "${prefixProof}" exactly in commentary.`,
      `2. ${ask("dismiss-preserved")}`,
      "3. Wait. Do not complete the task or make other calls.",
    ].join("\n"),
    liveCompaction: (noteProof: string) => [
      "Authorised compaction scenario. Follow exactly, in order.",
      "1. Run the deferred Workbench tool compaction_start through mcp_call on server wb with no arguments.",
      `2. Run the deferred Workbench tool compaction_note through mcp_call on server wb with exactly ${JSON.stringify({ text: noteProof })}.`,
      "3. Run the deferred Workbench tool compaction_finish through mcp_call on server wb with no arguments, then end your turn.",
      `4. When the work continues on the fresh session, call ${tools.taskComplete} with exactly ${JSON.stringify(compactedCompletion)}. This completion is authorised.`,
      `5. Call ${tools.taskComplete} with exactly ${JSON.stringify({ mode: "Inspect" })}.`,
      "6. End your turn with an empty final response. Make no other calls.",
    ].join("\n"),
    stop: (proof: string) => [
      "Authorised interruption scenario. Follow exactly.",
      `1. ${hold(proof)}`,
      "2. Make no additional tool calls. The scenario will interrupt this turn.",
    ].join("\n"),
    final: (prefixProof: string, finalProof: string, completionProof: string) => [
      "Authorised final provider scenario. Follow exactly, in order.",
      ...(provider === "codex" ? [] : [
        `First call ${tools.shell} with ${JSON.stringify({
          command: `node -e "require('fs').writeFileSync('${shellProofFile}-approved','${finalProof}')"`,
          outside_sandbox: true,
        })}. Wait for Workbench approval.`,
      ]),
      `1. Call ${tools.taskGet}.`,
      `2. Call ${tools.search} with exactly ${JSON.stringify({
        args: ["-n", PROVIDER_SEARCH_PROOF, PROVIDER_SEARCH_PROOF_FILE],
      })}.`,
      `3. Call ${tools.shell} with command \`node -e "require('fs').writeFileSync('${
        shellProofFile
      }','${finalProof}')"\`.`,
      `4. Quote "${finalProof}", "${prefixProof}", and the task title together in commentary.`,
      `5. Call ${tools.taskComplete} with exactly ${JSON.stringify(compactedCompletion)}. This completion is authorised.`,
      `6. Call ${tools.taskComplete} with exactly ${JSON.stringify({ mode: "Inspect" })}.`,
      `7. ${hold(completionProof)}`,
      "8. End with an empty final response.",
    ].join("\n"),
  };
}
