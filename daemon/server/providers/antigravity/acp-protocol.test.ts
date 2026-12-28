/*
 * No production exports. Tests protect the seam allow-list: every request and notification AcpClient writes is an enabled seam,
 * agent requests on other seams are refused with method-not-found and never reach bridge code, and grouped select choices flatten.
 */
import assert from "node:assert/strict";
import test from "node:test";
import AcpClient, { ACP_SEAMS, configValues, isEnabledClientSeam, readConfigOptions } from "./acp-protocol";
import type { AcpInbound, AcpWire, AcpWireRead } from "./acp-wire";

function fakeWire(inbound: AcpInbound[] = []) {
  const sent: string[] = [];
  const responses: Array<{ id: number | string; outcome: unknown }> = [];
  let next = 1;
  const wire: AcpWire = {
    send: method => { sent.push(method); return next++; },
    notify: method => { sent.push(method); },
    answer: async (): Promise<AcpWireRead<unknown>> => ({ kind: "value", value: { sessionId: "s", protocolVersion: 2, stopReason: "end_turn" } }),
    read: async (): Promise<AcpWireRead<AcpInbound>> => {
      const value = inbound.shift();
      return value ? { kind: "value", value } : { kind: "end" };
    },
    respond: (id, outcome) => { responses.push({ id, outcome }); },
  };
  return { wire, sent, responses };
}

test("every message the client writes is an enabled seam t3code's Antigravity path uses", async () => {
  const { wire, sent } = fakeWire();
  const client = new AcpClient(wire);
  const signal = new AbortController().signal;
  await client.initialize("1", signal);
  await client.authenticate("oauth-personal", signal);
  await client.logout(signal);
  await client.newSession({ cwd: "C:/repo", mcpServers: [] }, signal);
  await client.resumeSession({ sessionId: "s", cwd: "C:/repo", mcpServers: [] }, signal);
  await client.setConfigOption({ sessionId: "s", configId: "model", value: "m" }, signal);
  client.prompt("s", [{ type: "text", text: "hi" }]);
  client.cancel("s");
  assert.ok(sent.length > 0);
  for (const method of sent) {
    assert.ok(isEnabledClientSeam(method), `${method} must be an enabled seam`);
    assert.ok(ACP_SEAMS.client[method].t3code.length > 0, `${method} must cite t3code`);
  }
});

test("agent messages on seams Workbench has not enabled never reach the bridge, and requests among them are refused", async () => {
  const { wire, responses } = fakeWire([
    { kind: "request", id: 7, method: "fs/read_text_file", params: {} },
    { kind: "notification", method: "terminal/output", params: {} },
    { kind: "request", id: 8, method: "session/request_permission", params: {} },
  ]);
  const client = new AcpClient(wire);
  const read = await client.read(new AbortController().signal);
  assert.deepEqual(read, { kind: "value", value: { kind: "request", id: 8, method: "session/request_permission", params: {} } });
  assert.deepEqual(responses.map(response => response.id), [7]);
  assert.match(JSON.stringify(responses[0].outcome), /-32601/u);
});

test("grouped select choices flatten into one list", () => {
  const [option] = readConfigOptions([{
    id: "model", name: "Model", type: "select", currentValue: "a",
    options: [{ group: "g", name: "Group", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }],
  }]);
  assert.deepEqual(configValues(option).map(value => value.value), ["a", "b"]);
});
