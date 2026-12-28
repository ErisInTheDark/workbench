/*
 * No production exports. Tests protect agy's file-tool claim hook: a claimed Path is allowed (relative ones resolved against the
 * hook's cwd), an unclaimed one is denied with the claim instruction, and anything the hook cannot check denies, since agy's hooks
 * fail open.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { WorkbenchFileClaimCheckResult } from "../../lib/workbench/file-claim-check";
import AntigravityToolsController from "./AntigravityToolsController";

const threadId = "00000000-0000-4000-8000-000000000001";
const cwd = path.resolve("/repo");
const tools = new AntigravityToolsController({
  threads: { resolveScope: () => { throw new Error("unused"); } },
  transcript: {} as never,
  prepareExecution: async () => { throw new Error("unused"); },
});
const signal = new AbortController().signal;
const hook = (args: Record<string, unknown>, hookCwd: string | null = cwd) =>
  JSON.stringify({ ...hookCwd === null ? {} : { cwd: hookCwd }, toolCall: { name: "write_file", args } });

function checker(result: Partial<WorkbenchFileClaimCheckResult>) {
  const asked: string[][] = [];
  const check = async (request: { paths: string[] }) => {
    asked.push(request.paths);
    return { allowed: false, uncoveredPaths: [], ...result };
  };
  return { asked, check };
}

test("a claimed Path is allowed, resolved against the hook's cwd", async () => {
  const { asked, check } = checker({ allowed: true });
  assert.equal(await tools.patchClaims({ raw: hook({ Path: "src/a.ts" }), callerThreadId: threadId }, check, signal), "{}");
  assert.deepEqual(asked, [[path.resolve(cwd, "src/a.ts")]]);
});

test("an unclaimed Path is denied with the claim instruction", async () => {
  const { check } = checker({ uncoveredPaths: [path.resolve(cwd, "a.ts")] });
  const answer = JSON.parse(await tools.patchClaims({ raw: hook({ Path: "a.ts" }), callerThreadId: threadId }, check, signal));
  assert.equal(answer.decision, "deny");
  assert.match(answer.reason, /Claim every path before editing/u);
});

test("whatever cannot be checked is denied", async () => {
  const { asked, check } = checker({ allowed: true });
  for (const [raw, caller] of [
    [hook({ Path: "a.ts" }), null],
    ["not json", threadId],
    [hook({}), threadId],
    [hook({ Path: "a.ts" }, null), threadId],
  ] as const) {
    assert.equal(JSON.parse(await tools.patchClaims({ raw, callerThreadId: caller }, check, signal)).decision, "deny", raw);
  }
  const failing = async () => { throw new Error("daemon busy"); };
  assert.equal(JSON.parse(await tools.patchClaims({ raw: hook({ Path: "a.ts" }), callerThreadId: threadId }, failing, signal)).decision, "deny");
  assert.deepEqual(asked, []);
});
