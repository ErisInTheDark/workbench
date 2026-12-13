/*
 * No production exports. Protects that `mcp_call` text shows a result's data once, with links its text lacks, and keepable values.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { formatMcpToolListing, formatMcpToolResult, readMcpResultValue } from "./mcp-tool-search";

test("a kept result prefers structured content, then a JSON text part, then plain text", () => {
  const structured = { cards: [1] };
  assert.deepEqual(readMcpResultValue({ content: [{ type: "text", text: "summary" }], structuredContent: structured }), structured);
  assert.deepEqual(readMcpResultValue({ content: [
    { type: "text", text: '{"successful":true,"data":{"cards":[]}}' }, { type: "text", text: "a hint line" },
  ] }), { successful: true, data: { cards: [] } });
  assert.equal(readMcpResultValue({ content: [{ type: "text", text: "plain" }, { type: "text", text: "words" }] }), "plain\nwords");
});

test("a wrapped server's own search matches are listed first, in its order, even without local term hits", () => {
  const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: "object" } });
  const text = formatMcpToolListing([
    { server: "composio", status: "ready", search: true, tools: [
      { tool: tool("GOOGLEDRIVE_DOWNLOAD_FILE", "Downloads a Drive file's content."), allowed: false, ranked: true },
      { tool: tool("GOOGLEDRIVE_FIND_FILE", "Search Drive."), allowed: false, ranked: true },
    ] },
    { server: "docs", status: "ready", tools: [{ tool: tool("EXPORT_DOC", "Export a doc as markdown."), allowed: false }] },
  ], "export doc markdown", true);
  const order = [...text.matchAll(/^(\w+)\/(\w+)$/gmu)].map(match => match[2]);
  assert.deepEqual(order, ["GOOGLEDRIVE_DOWNLOAD_FILE", "GOOGLEDRIVE_FIND_FILE", "EXPORT_DOC"]);
});

test("a query-less listing says which servers are search-based", () => {
  const text = formatMcpToolListing([{ server: "composio", status: "ready", search: true, tools: [] }], undefined);
  assert.match(text, /composio is search-based/u);
});

const authorization = { authorization_url: "https://example.test/authorize" };

test("structured fields beside a text sentence reach the agent", () => {
  const text = formatMcpToolResult({
    content: [{ type: "text", text: "The end user must click the link to authorize." }],
    structuredContent: authorization,
    isError: true,
  });
  assert.match(text, /click the link/);
  assert.match(text, /https:\/\/example\.test\/authorize/);
});

test("structured content beside a text summary is omitted, keeping only its links", () => {
  const text = formatMcpToolResult({
    content: [{ type: "text", text: "24 frames compared, 2 differ." }],
    structuredContent: { frames: [{ diff: "frame-detail-payload" }], report: "https://example.test/report" },
  });
  assert.match(text, /2 differ/);
  assert.doesNotMatch(text, /frame-detail-payload/);
  assert.match(text, /https:\/\/example\.test\/report/);
});

test("structured content mirrored as text prints once", () => {
  const text = formatMcpToolResult({
    content: [{ type: "text", text: JSON.stringify(authorization) }],
    structuredContent: authorization,
  });
  assert.equal(text.split("https://example.test/authorize").length - 1, 1);
});

test("structured content wrapping a mirrored array in its only field prints once", () => {
  const matches = [{ tool: "export", url: "https://example.test/one" }];
  const text = formatMcpToolResult({ content: [{ type: "text", text: JSON.stringify(matches) }], structuredContent: { matches } });
  assert.equal(text.split("https://example.test/one").length - 1, 1);
});

test("structured-only results still print", () => {
  assert.match(formatMcpToolResult({ content: [], structuredContent: authorization }), /example\.test\/authorize/);
});
