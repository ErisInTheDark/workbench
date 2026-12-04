import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";

import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";

import type { SkillMcpCall, SkillMcpMatcherBundle } from "./skill-mcp-matcher-contract.ts";
import SkillMcpMatcherRuntime, { readSkillMcpPresentation, type SkillMcpMatchFailure } from "./SkillMcpMatcherRuntime.ts";

let module: QuickJSWASMModule;
const runtimes: SkillMcpMatcherRuntime[] = [];

before(async () => { module = await newQuickJSWASMModuleFromVariant(variant); });
after(() => { for (const runtime of runtimes) runtime.dispose(); });

/** A bundle as the compiler emits it: matchers assigned to the global the prelude reads. */
function bundle(skillName: string, matchers: string): SkillMcpMatcherBundle {
  const code = `var __wbSkillMcpMatchers = { default: [${matchers}] };`;
  return { skillName, skillPath: `/skills/${skillName}/SKILL.md`, revision: createHash("sha256").update(code).digest("hex"), code };
}

function runtime(bundles: SkillMcpMatcherBundle[], failures: SkillMcpMatchFailure[] = []) {
  const created = new SkillMcpMatcherRuntime(module, bundles, { onFailure: failure => failures.push(failure) });
  runtimes.push(created);
  return created;
}

const call: SkillMcpCall = {
  server: "azure-devops", tool: "pipelines_build", arguments: { action: "list", project: "Wayward", buildIds: [23611] },
  keep: null, status: "completed", error: null, result: null,
};

const listBuilds = `call => call.tool === "pipelines_build" && call.arguments.action === "list"
  ? { verb: ["Listing", "Listed"], summary: ["builds", { code: call.arguments.buildIds.join(", ") }, "in", { code: call.arguments.project }],
      chip: { id: "builds", verb: "builds", icon: "git" } }
  : null`;

test("the first active skill presenting a call wins, and skills returning null pass it on", () => {
  const matchers = runtime([bundle("other", "() => null"), bundle("devops", listBuilds), bundle("late", `() => ({ verb: ["A", "B"] })`)]);
  const match = matchers.match(call);
  assert.equal(match?.skillName, "devops");
  assert.deepEqual(match?.presentation.summary, ["builds", { code: "23611" }, "in", { code: "Wayward" }]);
  assert.equal(match?.presentation.display, "step");
  assert.equal(matchers.match({ ...call, server: "elsewhere", tool: "other" })?.skillName, "late");
});

test("event matchers answer only for event batches, and call matchers only for calls, within one skill", () => {
  const pings = `Object.assign(batch => batch.event === "discord.ping"
    ? { component: "DiscordMessages", summary: ["pings in", { code: batch.arguments.channel }, String(batch.events.length)] }
    : null, { wbMatches: "events" })`;
  const failures: SkillMcpMatchFailure[] = [];
  const matchers = runtime([bundle("discord", `${pings}, ${listBuilds}`)], failures);
  const batch = {
    server: "discord", event: "discord.ping", arguments: { channel: "1180" }, title: "Deploy pings",
    events: [{ id: "m1", at: "2026-11-13T00:00:00Z", data: { text: "hi" } }],
  };
  const match = matchers.matchEvents(batch);
  assert.deepEqual(match?.presentation, { component: "DiscordMessages", summary: ["pings in", { code: "1180" }, "1"] });
  assert.equal(matchers.matchEvents({ ...batch, event: "other" }), null);
  assert.equal(matchers.match(call)?.presentation.verb[1], "Listed", "a call never reaches the event matcher");
  assert.deepEqual(failures, [], "a batch never reaches the call matcher, which would throw on it");
});

test("a throwing matcher fails only its call and is reported once", () => {
  const failures: SkillMcpMatchFailure[] = [];
  const matchers = runtime([bundle("flaky", `call => { if (call.arguments.action === "list") throw new Error("nope"); return null; }`), bundle("devops", listBuilds)], failures);
  assert.equal(matchers.match(call)?.skillName, "devops");
  assert.equal(matchers.match(call)?.skillName, "devops");
  assert.equal(matchers.match({ ...call, arguments: { action: "queue" } }), null);
  assert.equal(failures.length, 1);
  assert.match(failures[0]!.message, /threw: Error: nope/u);
});

test("a runaway matcher stops answering instead of freezing its host", () => {
  const failures: SkillMcpMatchFailure[] = [];
  const matchers = runtime([bundle("loop", "() => { for (;;) {} }"), bundle("devops", listBuilds)], failures);
  assert.equal(matchers.match(call)?.skillName, "devops");
  assert.match(failures[0]!.message, /Matcher stopped/u);
  const started = Date.now();
  assert.equal(matchers.match(call)?.skillName, "devops");
  assert.ok(Date.now() - started < 25, "a stopped matcher is skipped without running again");
});

test("a deeply recursing matcher fails only its skill instead of crashing its host", () => {
  const failures: SkillMcpMatchFailure[] = [];
  const matchers = runtime([bundle("deep", "() => { const deeper = depth => deeper(depth + 1); return deeper(0); }"), bundle("devops", listBuilds)], failures);
  assert.equal(matchers.match(call)?.skillName, "devops");
  assert.equal(failures.length, 1);
  assert.match(failures[0]!.message, /Matcher stopped/u);
  matchers.dispose();
});

test("output outside the presentation contract is rejected with its reason", () => {
  const failures: SkillMcpMatchFailure[] = [];
  const matchers = runtime([bundle("bad", `() => ({ verb: ["Listing", "Listed"], display: { card: "Not Valid" } })`)], failures);
  const report = matchers.report(call);
  assert.equal(report.match, null);
  assert.match(report.failures[0]!.message, /Matcher output is invalid/u);
});

test("skills may draw their own icons, but only as path data in a numeric box", () => {
  const drawn = { svg: { paths: ["M0 0h24v24H0z"], viewBox: "0 0 256 256", mode: "fill" } };
  const presented = readSkillMcpPresentation(JSON.stringify({ verb: ["A", "B"], icon: drawn, chip: { id: "x", verb: "x", icon: drawn } }));
  assert.equal(presented.kind, "matched");
  for (const svg of [{ paths: ["M0 0"], viewBox: "0 0 24 24\" onload=\"x" }, { paths: [] }, { paths: ["M0 0"], mode: "both" }]) {
    assert.equal(readSkillMcpPresentation(JSON.stringify({ verb: ["A", "B"], icon: { svg } })).kind, "failed");
  }
});

test("an inline component part needs its stand-in text", () => {
  const part = { component: "TrelloLabel", props: { name: "Bug", color: "#f87168" }, text: "Bug" };
  assert.equal(readSkillMcpPresentation(JSON.stringify({ verb: ["A", "B"], summary: [part] })).kind, "matched");
  assert.equal(readSkillMcpPresentation(JSON.stringify({ verb: ["A", "B"], summary: [{ ...part, text: "" }] })).kind, "failed");
  assert.equal(readSkillMcpPresentation(JSON.stringify({ verb: ["A", "B"], summary: [{ component: "TrelloLabel" }] })).kind, "failed");
});

test("each skill's matchers read only their own memory", () => {
  const reader = (name: string) => bundle(name, `call => call.tool === "${name}" ? { verb: ["A", "B"], summary: [JSON.stringify(call.memory)] } : null`);
  const matchers = runtime([reader("first"), reader("second")]);
  const memory = new Map([["/skills/first/SKILL.md", { card: "Fix" }]]);
  assert.deepEqual(matchers.match({ ...call, tool: "first" }, { memory })?.presentation.summary, ["{\"card\":\"Fix\"}"]);
  assert.deepEqual(matchers.match({ ...call, tool: "second" }, { memory })?.presentation.summary, ["{}"]);
});

test("a bundle without a matcher export reports a load failure", () => {
  const matchers = runtime([{ ...bundle("empty", ""), code: "var __wbSkillMcpMatchers = { default: 4 };" }]);
  assert.match(matchers.report(call).failures[0]!.message, /failed to load: .*defineMcpMatcher/u);
});
