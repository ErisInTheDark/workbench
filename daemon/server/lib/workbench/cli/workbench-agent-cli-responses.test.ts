/*
 * No production exports. Tests protect that transcript-only facts (subagent identities, a `tool-result` envelope's row facts,
 * a template's rendered input) reach the tool result's row metadata, never its structured content, while the answer an agent
 * reads stays exactly what it was.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { adaptWorkbenchAgentCliResponse, toWorkbenchToolCallResult } from "./workbench-agent-cli-responses";
import type { WorkbenchAgentCliRequest } from "./workbench-agent-cli-commands";

const identities = [{ directSubagentIndex: 2, name: "Mira", parentThreadId: "parent", threadId: "mira" }];
const request = (responseKind: WorkbenchAgentCliRequest["responseKind"]): WorkbenchAgentCliRequest => ({
  body: {}, method: "POST", path: "/api/subagents", responseKind,
});

function adapt(responseKind: WorkbenchAgentCliRequest["responseKind"], payload: object | string) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return adaptWorkbenchAgentCliResponse({ httpOk: true, request: request(responseKind), text });
}

test("identities become row facts and leave every printed answer as it was", () => {
  const cases: Array<[WorkbenchAgentCliRequest["responseKind"], object]> = [
    ["subagent-create", { threadId: "mira" }],
    ["subagent-settle", { settled: [{ name: "Mira", threadId: "mira" }], blocked: [], lanes: { working: [], waiting: [], idle: [] } }],
    ["native", {}],
    ["native", { held: true }],
    ["subagent-wait", { text: "Mira finished its turn.\n" }],
  ];
  for (const [kind, payload] of cases) {
    const without = adapt(kind, payload);
    const withIdentities = adapt(kind, { ...payload, subagentIdentities: identities });
    assert.equal(withIdentities.stdout, without.stdout, kind);
    assert.deepEqual(withIdentities.rowFacts, { ...without.rowFacts, subagentIdentities: identities }, kind);
    assert.deepEqual(toWorkbenchToolCallResult(withIdentities).structuredContent, toWorkbenchToolCallResult(without).structuredContent, kind);
  }
});

test("a tool result carries its real structured result to the caller and its row facts only in metadata", () => {
  const recall = toWorkbenchToolCallResult(adapt("tool-result", { text: "page\n", rowFacts: { recordKinds: ["commentary"], matches: null } }));
  assert.deepEqual(recall, {
    content: [{ type: "text", text: "page\n" }], isError: false,
    _meta: { "workbench/row": { recordKinds: ["commentary"], matches: null } },
  }, "code-mode scripts read the page, not the row's decoration");
  const web = toWorkbenchToolCallResult(adapt("tool-result", { text: "results\n", structuredContent: { provider: "x", results: [] } }));
  assert.deepEqual(web.structuredContent, { provider: "x", results: [] });
  assert.equal(web._meta, undefined);
});

test("a templated call's row learns the text it sent; a plain call's row gains nothing", () => {
  const templated = { ...request("subagent-create") };
  Object.defineProperty(templated, "renderedInput", { enumerable: false, value: { message: "one task: sweep" } });
  const rendered = adaptWorkbenchAgentCliResponse({ httpOk: true, request: templated, text: JSON.stringify({ threadId: "mira" }) });
  assert.deepEqual(rendered.rowFacts, { renderedInput: { message: "one task: sweep" } });
  assert.equal(rendered.stdout, adapt("subagent-create", { threadId: "mira" }).stdout, "the agent reads the same answer");
  assert.equal(adapt("subagent-create", { threadId: "mira" }).rowFacts, undefined);
});

test("a wait that answered in plain text prints it unchanged", () => {
  assert.equal(adapt("subagent-wait", "No selected child became ready before the yield time.").stdout,
    "No selected child became ready before the yield time.");
});
