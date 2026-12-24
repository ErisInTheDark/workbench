/*
 * No production exports. A scripted stand-in for `dxlint lsp` over stdio, for language session tests.
 * `test/state` answers what it was told; `test/outdated` makes it send `dxlint/outdated`.
 */
let buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map();
const state = { args: process.argv.slice(2), initialize: null, settings: null, opened: [], changes: [], watched: [], focus: [] };

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
}

function ask(method, params) {
  const id = `server-${nextId++}`;
  send({ id, method, params });
  return new Promise(resolve => pending.set(id, resolve));
}

function diagnose(uri, version) {
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
    severity: 2, code: "no-foo", source: "dxlint", message: `version ${version}`,
  }] } });
}

const requests = {
  initialize: params => {
    state.initialize = params;
    return { capabilities: {
      codeActionProvider: { resolveProvider: true },
      experimental: { highlights: { tokenTypes: ["keyword", "variable-other"] } },
    } };
  },
  shutdown: () => null,
  "dxlint/semanticTokens": () => ({ data: [0, 0, 3, 0, 0, 0, 4, 3, 0, 0] }),
  "dxlint/hostedTokens": () => ({ data: [0, 4, 3, 0, 0], legend: { tokenTypes: ["variable"], tokenModifiers: [] } }),
  "textDocument/hover": params => ({ contents: { kind: "markdown", value: `at ${params.position.line}:${params.position.character}` } }),
  "textDocument/codeAction": params => [{ title: "fix foo", kind: "quickfix", diagnostics: params.context.diagnostics, data: 7 }],
  "codeAction/resolve": action => ({ ...action, edit: { changes: { [state.opened[0].uri]: [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "bar",
  }] } } }),
  "test/state": () => state,
  "test/outdated": () => { send({ method: "dxlint/outdated", params: null }); return null; },
};

/** Answers `test/split` in two writes, the second only once told `test/continue`, so the client must join them. */
let continueSplit = null;
function split(id) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: { text: "é split ✓" } }), "utf8");
  const whole = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  const cut = whole.indexOf(0xc3) + 1;
  process.stdout.write(whole.subarray(0, cut));
  continueSplit = () => process.stdout.write(whole.subarray(cut));
}

const notifications = {
  initialized: async () => {
    state.settings = await ask("dxlint/settings", { sections: ["typescript", "eslint"] });
    send({ method: "test/settings", params: state.settings });
  },
  exit: () => process.exit(0),
  "textDocument/didOpen": params => {
    state.opened.push(params.textDocument);
    diagnose(params.textDocument.uri, params.textDocument.version);
  },
  "textDocument/didChange": params => {
    state.changes.push(params);
    diagnose(params.textDocument.uri, params.textDocument.version);
  },
  "workspace/didChangeWatchedFiles": params => { state.watched.push(...params.changes); },
  "dxlint/focus": params => { state.focus.push(params); },
  "test/continue": () => continueSplit?.(),
};

process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString("utf8"));
    buffer = buffer.subarray(end + 4 + length);
    if (message.method === undefined) {
      pending.get(message.id)?.(message.result);
      pending.delete(message.id);
    } else if (message.id === undefined) {
      notifications[message.method]?.(message.params);
    } else if (message.method === "test/split") {
      split(message.id);
    } else {
      const handler = requests[message.method];
      if (handler) send({ id: message.id, result: handler(message.params) });
      else send({ id: message.id, error: { code: -32601, message: `no ${message.method}` } });
    }
  }
});
