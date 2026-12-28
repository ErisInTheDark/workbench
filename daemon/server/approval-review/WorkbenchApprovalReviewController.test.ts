/*
 * No production exports. Tests protect reviewer settings and dispatch: sealed keys stay device-bound, a review only runs with a
 * selected, usable reviewer on the requesting thread's context (Codex without instructions), and classification only reaches Jev reviewers.
 */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";
import Database from "better-sqlite3";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable } from "workbench-shared/database/schema/schema-definition";
import { approvalReviewSecrets, approvalReviewSelection } from "../lib/workbench/database/schema/approval-review-schema";
import { RISK_AXES } from "./systemone-approval-reviewer";
import WorkbenchApprovalReviewController, { type WorkbenchApprovalReviewOptions } from "./WorkbenchApprovalReviewController";

const subject = {
  kind: "command" as const, command: "winget install foo", cwd: "C:/", commandActions: [],
  justification: "User asked to install foo.", networkTarget: null, rememberable: true,
};

function setup(overrides: Partial<WorkbenchApprovalReviewOptions> = {}) {
  const warnings: string[] = [];
  const database = new Database(":memory:");
  const tables = { [approvalReviewSelection.name]: approvalReviewSelection, [approvalReviewSecrets.name]: approvalReviewSecrets };
  for (const table of Object.values(tables)) database.exec(renderCreateTable(table));
  const port: WorkbenchApprovalReviewOptions["database"] = {
    query: async <Row extends WorkbenchDatabaseRow>(query: Parameters<WorkbenchApprovalReviewOptions["database"]["query"]>[0]) => {
      const compiled = compileWorkbenchDatabaseStatement(tables, query);
      return database.prepare(compiled.sql).all(...compiled.parameters) as Row[];
    },
    executeTransaction: async statements => database.transaction(() => {
      let changes = 0;
      for (const statement of statements) {
        const compiled = compileWorkbenchDatabaseStatement(tables, statement);
        changes += database.prepare(compiled.sql).run(...compiled.parameters).changes;
      }
      return { changes };
    })(),
  };
  const contextReads: string[] = [];
  const context: WorkbenchApprovalReviewOptions["context"] = {
    read: async (threadId, request) => {
      contextReads.push(threadId);
      const command = request.kind === "command" ? request.command : null;
      return { state: { setting: "test", machine: "win32", action: { command }, code: [], narrative: [] }, instructions: "project rules" };
    },
  };
  const create = (options: Partial<WorkbenchApprovalReviewOptions> = {}) => new WorkbenchApprovalReviewController({
    database: port, readDeviceIdentity: async () => "device-a", readOpenCodeGoKey: async () => null, context,
    codexReviewer: () => null, user: () => "chiri", log: entry => { warnings.push(plainProcessLog(entry)); },
    fetch: (async () => { throw new Error("offline in tests"); }) as unknown as typeof fetch,
    ...overrides, ...options,
  });
  return { create, contextReads, warnings, close: () => database.close() };
}

const request = { threadId: "thread-parent", subject: { ...subject, requester: "thread-child" } };

test("a saved key survives owner replacement, is never stored in plain text, and another device reads it as unset", async () => {
  const { create, close } = setup();
  try {
    await create().update({ selected: "typesafe-jev", secrets: { "typesafe-jev": "ts-key" } });
    const reread = await create().read();
    assert.equal(reread.selected, "typesafe-jev");
    const typesafe = reread.reviewers.find(reviewer => reviewer.id === "typesafe-jev");
    assert.equal(typesafe?.ready, true);
    assert.equal(typesafe?.secret, "ts-key");
    const elsewhere = await create({ readDeviceIdentity: async () => "device-b" }).read();
    assert.equal(elsewhere.reviewers.find(reviewer => reviewer.id === "typesafe-jev")?.ready, false);
    await create().update({ secrets: { "typesafe-jev": null } });
    assert.equal((await create().read()).reviewers.find(reviewer => reviewer.id === "typesafe-jev")?.secret, null);
    await assert.rejects(create().update({ secrets: { "opencode-go-jev": "nope" } }), /Workbench-held key/u);
  } finally { close(); }
});

test("reviews go to the selected reviewer with the requesting thread's context, and refuse without a selection or usable credential", async () => {
  const { create, contextReads, close } = setup();
  try {
    await assert.rejects(create().review(request, new AbortController().signal), /No auto-approve reviewer/u);

    await create().update({ selected: "opencode-go-jev" });
    await assert.rejects(create().review(request, new AbortController().signal), /no usable credential/u);
    const sent: string[] = [];
    const risky = Object.fromEntries(RISK_AXES.map(axis => [axis.id, { type: "noul", noul: 0.9 }]));
    const go = create({ readOpenCodeGoKey: async () => "go-key", fetch: jevFetch(sent, risky) });
    assert.equal((await go.review(request, new AbortController().signal)).decision, "manual");
    assert.deepEqual(contextReads, ["thread-child"]);
    // The first pass asked, so the second pass with instructions ran too.
    assert.deepEqual(sent, Array(2).fill("https://opencode.ai/inference/go/systemone/v1/systemone Bearer go-key jev-1.16"));

    await create().update({ selected: "codex-auto-review" });
    await assert.rejects(create().review(request, new AbortController().signal), /Codex is not installed/u);
    const states: string[] = [];
    const codex = create({ codexReviewer: () => ({
      availability: async () => ({ ready: true, detail: null }),
      review: async state => { states.push(state); return { decision: "allow", assessment: "low risk", rationale: null }; },
    }) });
    assert.equal((await codex.review({ threadId: "thread-parent", subject }, new AbortController().signal)).decision, "allow");
    assert.equal(contextReads.at(-1), "thread-parent");
    assert.match(states[0], /winget install foo/u);
    assert.doesNotMatch(states[0], /project rules/u);
  } finally { close(); }
});

function jevFetch(sent: string[], answers: object) {
  return (async (url: string, init: RequestInit) => {
    sent.push(`${url} ${(init.headers as Record<string, string>).Authorization} ${JSON.parse(String(init.body)).model}`);
    return new Response(JSON.stringify({ model: "jev-test", answers }));
  }) as unknown as typeof fetch;
}

const greeting = { state: "hi there", questions: { greeting: { type: "noul" as const, instructions: "Is this a greeting?" } } };

test("classification uses the selected Jev reviewer, else the first Jev reviewer with a credential, never Codex", async () => {
  const { create, close } = setup();
  try {
    await assert.rejects(create().classify(greeting, new AbortController().signal), /No Jev reviewer/u);

    await create().update({ selected: "codex-auto-review", secrets: { "typesafe-jev": "ts-key" } });
    const sent: string[] = [];
    const codexSelected = create({ readOpenCodeGoKey: async () => "go-key", fetch: jevFetch(sent, { greeting: { type: "noul", noul: 0.97 } }) });
    assert.deepEqual(await codexSelected.classify(greeting, new AbortController().signal), {
      model: "jev-test", answers: { greeting: { type: "noul", noul: 0.97 } },
    });
    assert.deepEqual(sent, ["https://api.typesafe.ai/v1/systemone Bearer ts-key jev-latest"]);

    await create().update({ selected: "opencode-go-jev" });
    const preferred: string[] = [];
    await create({ readOpenCodeGoKey: async () => "go-key", fetch: jevFetch(preferred, { greeting: { type: "noul", noul: 0.97 } }) })
      .classify(greeting, new AbortController().signal);
    assert.deepEqual(preferred, ["https://opencode.ai/inference/go/systemone/v1/systemone Bearer go-key jev-1.16"]);

    const mismatched = create({ fetch: jevFetch([], { greeting: { type: "score", score: 1, confidence: 0.5 } }) });
    await assert.rejects(mismatched.classify(greeting, new AbortController().signal), /unexpected answer shape/u);
  } finally { close(); }
});

test("provider and credential failures read as unavailable reviewers and are reported, instead of failing the settings read", async () => {
  const { create, warnings, close } = setup();
  try {
    const snapshot = await create({
      readOpenCodeGoKey: async () => { throw new Error("bad auth.json"); },
      codexReviewer: () => ({
        availability: async () => { throw new Error("app server down"); },
        review: async () => ({ decision: "manual", assessment: "unused", rationale: null }),
      }),
    }).read();
    for (const reviewer of snapshot.reviewers.filter(item => item.id !== "typesafe-jev")) {
      assert.equal(reviewer.ready, false, reviewer.id);
      assert.ok(reviewer.detail, reviewer.id);
    }
    assert.ok(warnings.some(message => /app server down/u.test(message)));
    assert.ok(warnings.some(message => /bad auth\.json/u.test(message)));
  } finally { close(); }
});
