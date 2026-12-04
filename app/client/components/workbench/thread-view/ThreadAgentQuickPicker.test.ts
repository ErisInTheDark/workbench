/* No production exports. Tests protect quick agent choice identity and canonical selection matching. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchAgentOption } from "workbench-shared/types";
import { getThreadAgentQuickChoices } from "./ThreadAgentQuickPicker";

test("quick agent choices preserve catalogue identity and canonically mark the current agent", () => {
  const agents: WorkbenchAgentOption[] = [
    { name: "Reviewer", description: "Reviews changes.", path: "library:agents/reviewer.md" },
    { name: "Researcher", description: "Researches unfamiliar systems.", path: "library:agents/researcher.md" },
  ];

  const choices = getThreadAgentQuickChoices(agents, "library:agents\\researcher.md");

  assert.deepEqual(choices.map(({ agentPath, checked }) => ({ agentPath, checked })), [
    { agentPath: null, checked: false },
    { agentPath: "library:agents/reviewer.md", checked: false },
    { agentPath: "library:agents/researcher.md", checked: true },
  ]);
});
