/*
 * No production exports. Protect recording result handling: stop results become summaries naming what they measured,
 * `--out` keeps the driver's raw profile inside the workspace or refuses before running, starts pass through, and a
 * snapshot's temporary file never outlives its command.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { WorkbenchBrowseAgentAction, WorkbenchBrowseCommandResponse } from "workbench-shared/types";
import { normalizeWorkbenchBrowseAgentRequest, type WorkbenchBrowseAgentCommand } from "../actions/browse-action-registry";
import { runBrowseRecording } from "./browse-recordings";

const SNAPSHOT_TEXT = JSON.stringify({
  snapshot: {
    meta: {
      edge_fields: ["type", "name_or_index", "to_node"],
      edge_types: [["element", "property", "weak", "shortcut"]],
      node_fields: ["type", "name", "id", "self_size", "edge_count"],
      node_types: [["hidden", "object", "synthetic"]],
    },
  },
  nodes: [2, 0, 1, 0, 1, 1, 1, 3, 10, 1, 1, 2, 5, 40, 0],
  edges: [3, 1, 5, 1, 3, 10],
  strings: ["(root)", "Window", "Hoard", "hoard"],
});

function command(action: WorkbenchBrowseAgentAction): WorkbenchBrowseAgentCommand {
  const normalized = normalizeWorkbenchBrowseAgentRequest(action);
  assert.ok(normalized.ok && "runtimeRequest" in normalized.command);
  return normalized.command;
}

function response(stdout: object, ok = true): WorkbenchBrowseCommandResponse {
  return { durationMs: 1, exitCode: ok ? 0 : 1, ok, stderr: "", stdout: JSON.stringify(stdout) };
}

async function workspace(context: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "browse-recordings-"));
  context.after(async () => await fs.rm(root, { force: true, recursive: true }));
  return { cwd: root, signal: new AbortController().signal, workspaceRootPaths: [root] };
}

const base = { session: "perf", threadId: "thread-1" };

test("a heap sampling stop summarises its allocators and keeps the raw profile in --out", async (context) => {
  const recording = await workspace(context);
  const raw = {
    garbage: true,
    heap: { endBytes: 300, failure: null, peakBytes: 900, startBytes: 100 },
    profile: {
      head: {
        callFrame: { functionName: "(root)", lineNumber: 0, url: "" },
        children: [{ callFrame: { functionName: "buildRows", lineNumber: 29, url: "http://localhost/src/rows.ts" }, children: [], id: 2, selfSize: 2_097_152 }],
        id: 1,
        selfSize: 0,
      },
      samples: [{ nodeId: 2, ordinal: 1, size: 2_097_152 }],
    },
  };
  const result = await runBrowseRecording(
    command({ ...base, action: "heapSample", operation: "stop", outputPath: "out/alloc.heapprofile" }),
    recording,
    async () => response(raw),
  );
  assert.equal(result.ok, true);
  assert.match(result.stdout, /2\.0 MB {2}buildRows src\/rows\.ts:30/u);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(recording.cwd, "out", "alloc.heapprofile"), "utf8")), raw.profile);
});

test("--out outside the workspace refuses before the driver runs, and starts pass through untouched", async (context) => {
  const recording = await workspace(context);
  let ran = 0;
  const escaped = await runBrowseRecording(
    command({ ...base, action: "profile", operation: "stop", outputPath: "../escape.cpuprofile" }),
    recording,
    async () => { ran += 1; return response({}); },
  );
  assert.equal(escaped.ok, false);
  assert.equal(ran, 0);
  const started = await runBrowseRecording(
    command({ ...base, action: "heapSample", garbage: true, operation: "start" }),
    recording,
    async () => response({ garbage: true, sampling: true }),
  );
  assert.deepEqual(JSON.parse(started.stdout), { garbage: true, sampling: true });
});

test("snapshots summarise off the event loop and remove their temporary file whether or not the driver succeeds", async (context) => {
  const recording = await workspace(context);
  const written: string[] = [];
  const driver = (ok: boolean) => async (prepared: WorkbenchBrowseAgentCommand) => {
    const target = prepared.runtimeRequest.kind === "command" ? String(prepared.runtimeRequest.params.path) : "";
    written.push(target);
    await fs.writeFile(target, ok ? SNAPSHOT_TEXT : SNAPSHOT_TEXT.slice(0, 40));
    return response({ bytes: SNAPSHOT_TEXT.length, path: target }, ok);
  };
  const summary = await runBrowseRecording(command({ ...base, action: "heapSnapshot" }), recording, driver(true));
  assert.equal(summary.ok, true);
  assert.match(summary.stdout, /Hoard: Window\.hoard/u);
  const failedRun = await runBrowseRecording(command({ ...base, action: "heapSnapshot" }), recording, driver(false));
  assert.equal(failedRun.ok, false);
  assert.equal(written.length, 2);
  for (const target of written) assert.equal(existsSync(target), false, target);
});
