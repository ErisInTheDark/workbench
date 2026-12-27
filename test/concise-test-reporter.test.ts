/*
 * No exports. Tests protect process-level failure for uncaptured test output, failures reported once, concise build
 * failures and errors raised after a test ended.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);
const reporter = new URL("./concise-test-reporter.mjs", import.meta.url).href;

test("a failure is visible while the remaining test stream is still pending", async () => {
  const { default: report } = await import("./concise-test-reporter.mjs");
  const remaining = Promise.withResolvers<void>();
  const source = (async function* () {
    yield { type: "test:fail", data: { file: "first.test.ts", name: "failed case",
      details: { duration_ms: 1, error: new Error("visible failure") } } };
    await remaining.promise;
  })();
  const output = report(source);
  try {
    const first = await output.next();
    assert.equal(first.done, false);
    assert.ok(first.value?.includes("visible failure"));
  } finally {
    remaining.resolve();
    await Array.fromAsync(output);
  }
});

test("a failed assertion reports its diff once, without the runner's wrapper or colour codes", async () => {
  const { default: report } = await import("./concise-test-reporter.mjs");
  let assertion: Error | undefined;
  try { assert.deepEqual({ value: "left-sentinel" }, { value: "right-sentinel" }); } catch (error) { assertion = error as Error; }
  const wrapped = Object.assign(new Error(`\u001b[32m${assertion!.message}\u001b[39m`, { cause: assertion }), { code: "ERR_TEST_FAILURE" });
  let output = "";
  for await (const line of report((async function* () {
    yield { type: "test:fail", data: { file: "f.test.ts", name: "case", details: { duration_ms: 1, error: wrapped } } };
  })())) output += line;
  assert.equal(output.split("left-sentinel").length - 1, 1, output);
  // dxlint-ignore es-no-control-regex -- assert no ANSI escapes
  assert.doesNotMatch(output, /\u001b\[/u);
});

test("one shared failure, such as a failed before hook, prints its details once and points later tests at it", async () => {
  const { default: report } = await import("./concise-test-reporter.mjs");
  const shared = new Error("hook-sentinel");
  let output = "";
  for await (const line of report((async function* () {
    for (const name of ["first", "second", "third"]) {
      yield { type: "test:fail", data: { file: "f.test.ts", name, details: { duration_ms: 1, error: shared } } };
    }
    yield { type: "test:fail", data: { file: "f.test.ts", name: "distinct", details: { duration_ms: 1, error: new Error("other-sentinel") } } };
  })())) output += line;
  assert.equal(output.split("hook-sentinel").length - 1, 1, output);
  assert.match(output, /FAIL f\.test\.ts :: third[^\n]*\n[^\n]*same failure as f\.test\.ts :: first/u);
  assert.match(output, /other-sentinel/u);
  assert.match(output, /FAILURES \(4\)/u);
});

test("the same error thrown from each test's own call site prints its details once", async () => {
  const { default: report } = await import("./concise-test-reporter.mjs");
  const thrownAt = (line: number) => Object.assign(new Error("unsealed-sentinel"), {
    stack: `Error: unsealed-sentinel\n    at fixture (f.test.ts:22:3)\n    at TestContext.<anonymous> (f.test.ts:${line}:46)`,
  });
  let output = "";
  for await (const line of report((async function* () {
    for (const [index, name] of ["first", "second"].entries()) {
      yield { type: "test:fail", data: { file: "f.test.ts", name, details: { duration_ms: 1, error: thrownAt(100 + index) } } };
    }
  })())) output += line;
  assert.equal(output.split("unsealed-sentinel").length - 1, 1, output);
  assert.match(output, /FAIL f\.test\.ts :: second[^\n]*\n[^\n]*same failure as f\.test\.ts :: first/u);
});

test("a bundler build failure reports one line per error and note, without its stack-laden source excerpts", async () => {
  const { default: report } = await import("./concise-test-reporter.mjs");
  const stackNoise = "\n    at stack-sentinel (internal.js:1:1)";
  const location = (file: string, line: number) => ({ column: 4, file, length: 0, line, lineText: `source${stackNoise}`, namespace: "file", suggestion: "" });
  const failure = Object.assign(new Error(`Build failed with 1 error:\nwatched.ts:3:4: ERROR: missing-sentinel${stackNoise}`), {
    errors: [{
      detail: new Error("detail-sentinel"), id: "", location: location("loader.ts", 3), pluginName: "lifecycle", text: "missing-sentinel",
      notes: [{ location: location("importer.tsx", 79), text: "triggered by this import" }, { location: null, text: "location-free note" }],
    }],
    warnings: [],
  });
  let output = "";
  for await (const line of report((async function* () {
    yield { type: "test:fail", data: { file: "f.test.ts", name: "case", details: { duration_ms: 1, error: failure } } };
  })())) output += line;
  assert.match(output, /loader\.ts:3:4: \[plugin: lifecycle\] missing-sentinel\n {2}importer\.tsx:79:4: triggered by this import\n {2}location-free note/u);
  assert.equal(output.split("missing-sentinel").length - 1, 1, output);
  assert.doesNotMatch(output, /stack-sentinel|detail-sentinel/u);
});

for (const scenario of [
  { name: "silent passing tests", body: "", succeeds: true },
  { name: "passing tests reporting diagnostics", body: "context.diagnostic('quiet sentinel');", succeeds: true },
  { name: "uncaptured stdout", body: "process.stdout.write('stdout sentinel\\n');", succeeds: false },
  { name: "uncaptured stderr", body: "process.stderr.write('stderr sentinel\\n');", succeeds: false },
  { name: "ordinary assertion failures", body: "throw new Error('assertion sentinel');", succeeds: false },
  { name: "output beyond the display budget", body: "process.stdout.write('x'.repeat(20_000));", succeeds: false },
  { name: "errors after a test ended", body: "setImmediate(() => { throw new Error('late sentinel'); });", succeeds: false },
]) {
  test(`reporter preserves the exit outcome for ${scenario.name}`, async context => {
    const temporary = await WorkbenchTemporaryDirectory.create("workbench-noise-reporter-");
    const directory = temporary.path;
    context.after(() => temporary.dispose());
    const fixture = path.join(directory, "fixture.test.mjs");
    await writeFile(fixture, `import test from 'node:test';\ntest('fixture', (context) => { ${scenario.body} });\n`);
    let succeeded = true;
    let output: string;
    try {
      const result = await execute(process.execPath, ["--test", `--test-reporter=${reporter}`, fixture], {
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      });
      output = result.stdout;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "number") throw error;
      succeeded = false;
      output = String("stdout" in error ? error.stdout : "");
    }
    assert.equal(succeeded, scenario.succeeds);
    if (scenario.name === "uncaptured stdout") assert.ok(output.includes("stdout sentinel"));
    if (scenario.name === "uncaptured stderr") assert.ok(output.includes("stderr sentinel"));
    if (scenario.name === "ordinary assertion failures") assert.ok(output.includes("assertion sentinel"));
    if (scenario.name === "errors after a test ended") assert.ok(output.includes("late sentinel"), output);
    if (scenario.succeeds) assert.doesNotMatch(output, /DIAGNOSTIC |quiet sentinel/u, "passing files report no diagnostics");
  });
}
