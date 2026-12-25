/*
 * No production exports. Tests dotenv mapping, named store replacement, store waits, and missing-value policies.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { config, WorkbenchConfigError } from "./index.mjs";
import { STORE_UNAVAILABLE_EXIT_CODE } from "./WorkbenchConfigError.mjs";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";

// WB_STORES double-quoted arguments treat `\\` as one backslash.
const node = `"${process.execPath.replaceAll("\\", "\\\\")}"`;
const stores = [
  `echo: ${node} -e "process.stdout.write('<' + process.argv[1] + '>\\n')" {key}`,
  `ref: ${node} -e "process.stdout.write('$' + '{ref:again}')" {key}`,
  `broken: ${node} -e "process.stdout.write('leak'); process.stderr.write('store offline'); process.exit(4)" {key}`,
].join("; ");

async function envFile(t: TestContext, text: string) {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-config-");
  t.after(() => temporary.dispose());
  const file = path.join(temporary.path, ".env");
  await fs.writeFile(file, text);
  return file;
}

function unmanaged(t: TestContext) {
  const saved = { thread: process.env.WORKBENCH_THREAD_ID, codex: process.env.CODEX_THREAD_ID };
  delete process.env.WORKBENCH_THREAD_ID;
  delete process.env.CODEX_THREAD_ID;
  t.after(() => {
    if (saved.thread === undefined) delete process.env.WORKBENCH_THREAD_ID;
    else process.env.WORKBENCH_THREAD_ID = saved.thread;
    if (saved.codex !== undefined) process.env.CODEX_THREAD_ID = saved.codex;
  });
}

test("resolved references are replaced once and unresolved ones stay literal", async t => {
  unmanaged(t);
  const file = await envFile(t, [
    `WB_STORES=\`${stores}\``,
    "A=Bearer ${echo:token} and ${echo:token}",
    "B=${ref:x}",
    "C=${broken:k} ${unknown:k} ${PLAIN}",
    "D=${broken:j}",
  ].join("\n"));
  const warnings: string[] = [];
  const processEnv: Record<string, string> = {};
  const { parsed } = await config({ path: file, processEnv, warn: message => warnings.push(message) });
  assert.equal(parsed.A, "Bearer <token> and <token>");
  assert.equal(parsed.B, "${ref:again}");
  assert.equal(parsed.C, "${broken:k} ${unknown:k} ${PLAIN}");
  assert.equal(processEnv.A, parsed.A);
  assert.deepEqual(warnings, ["The broken store lookups for C, D exited with 4: store offline. The references were left unchanged."]);
});

test("required failures carry the store's stderr explanation but never its stdout", async t => {
  unmanaged(t);
  const file = await envFile(t, `WB_STORES=\`${stores}\`\nC=\${broken:k}\n`);
  const error = await rejectsWith(config({ path: file, processEnv: {}, required: ["C"] }));
  assert.deepEqual(error.lookupFailures, [{ name: "C", store: "broken", reason: "exit", exitCode: 4, detail: "store offline" }]);
  assert.match(error.message, /C \(broken exited with 4: store offline\)/);
  assert.doesNotMatch(error.message, /leak/);
});

test("without Workbench or a reachable store the file still loads with literal references", async t => {
  unmanaged(t);
  const file = await envFile(t, "WB_STORES=wb: workbench-missing-cli-for-test get {key}\nKEY=${wb:service}\nPLAIN=value\n");
  const processEnv: Record<string, string> = {};
  const { parsed } = await config({ path: file, processEnv, warn: () => {} });
  assert.deepEqual(parsed, { WB_STORES: "wb: workbench-missing-cli-for-test get {key}", KEY: "${wb:service}", PLAIN: "value" });
  assert.equal(processEnv.KEY, "${wb:service}");
});

test("existing variables win unless override is set", async t => {
  unmanaged(t);
  const file = await envFile(t, "KEEP=file\n");
  const processEnv: Record<string, string> = { KEEP: "existing" };
  await config({ path: file, processEnv });
  assert.equal(processEnv.KEEP, "existing");
  await config({ path: file, processEnv, override: true });
  assert.equal(processEnv.KEEP, "file");
});

test("async mapping sees merged inputs and finishes before lookups or environment writes", async t => {
  const first = await envFile(t, "KEEP=first\nDROP=unused\n");
  const second = await envFile(t, "KEEP=second\nOTHER=value\n");
  for (const override of [false, true]) {
    const processEnv = { KEEP: "existing" };
    let mappingFinished = false;
    let mappings = 0;
    const runner = {
      async run() {
        assert.equal(mappingFinished, true);
        assert.deepEqual(processEnv, { KEEP: "existing" });
        return { ok: true as const, stdout: "secret\n" };
      },
    };
    const { parsed } = await config({
      path: [first, second], processEnv, override, required: ["TOKEN"], runner,
      map: async (env: Record<string, string>) => {
        mappings++;
        assert.deepEqual(env, { KEEP: override ? "second" : "first", DROP: "unused", OTHER: "value" });
        await Promise.resolve();
        assert.deepEqual(processEnv, { KEEP: "existing" });
        mappingFinished = true;
        return { KEEP: `${env.KEEP}-mapped`, WB_STORES: "test: lookup {key}", TOKEN: "${test:key}" };
      },
    });
    assert.equal(mappings, 1);
    assert.deepEqual(parsed, {
      KEEP: override ? "second-mapped" : "first-mapped",
      WB_STORES: "test: lookup {key}", TOKEN: "secret",
    });
    assert.deepEqual(processEnv, { ...parsed, KEEP: override ? "second-mapped" : "existing" });
  }
});

test("sync mapping is checked by the missing-variable policy before population", async t => {
  const file = await envFile(t, "REQUIRED=present\n");
  const processEnv = { KEEP: "existing" };
  await assert.rejects(config({
    path: file, processEnv, required: ["REQUIRED"],
    map: () => ({ ADDED: "value" }),
  }), /\bREQUIRED\b/);
  assert.deepEqual(processEnv, { KEEP: "existing" });
  const { parsed } = await config({
    path: file, processEnv, required: ["ADDED"],
    map: () => ({ ADDED: "value" }),
  });
  assert.deepEqual(parsed, { ADDED: "value" });
  assert.deepEqual(processEnv, { KEEP: "existing", ADDED: "value" });
});

test("mapping failures and cancellation leave the environment untouched", async t => {
  const file = await envFile(t, "KEEP=changed\n");
  const failure = new Error("mapping failed");
  for (const mode of ["throw", "reject", "abort"]) {
    const processEnv = { KEEP: "existing" };
    const controller = new AbortController();
    await assert.rejects(config({
      path: file, processEnv, override: true, signal: controller.signal,
      map: (env: Record<string, string>) => {
        if (mode === "throw") throw failure;
        return Promise.resolve().then(() => {
          if (mode === "reject") throw failure;
          controller.abort(failure);
          return env;
        });
      },
    }), error => error === failure);
    assert.deepEqual(processEnv, { KEEP: "existing" });
  }
});

test("managed agent processes resolve store references through the configured runner", async t => {
  unmanaged(t);
  process.env.WORKBENCH_THREAD_ID = "thread";
  const file = await envFile(t, "WB_STORES=custom: custom-store {key}\nKEY=${custom:k}\n");
  const calls: string[][] = [];
  const runner = {
    async run(argv: string[]) {
      calls.push(argv);
      return { ok: true as const, stdout: "resolved\n" };
    },
  };
  const { parsed } = await config({ path: file, processEnv: {}, runner, warn: () => {} });
  assert.equal(parsed.KEY, "resolved");
  assert.deepEqual(calls, [["custom-store", "k"]]);
});

test("required mode blanks entire unresolved optional values but preserves successful empty and literal values", async t => {
  const file = await envFile(t, [
    "WB_STORES=test: lookup {key}",
    "REQUIRED=present",
    "PARTIAL=Bearer ${test:missing} ${test:good}",
    "UNKNOWN=${unknown:key}",
    "EMPTY=",
    "EMPTY_LOOKUP=${test:empty}",
    "LITERAL=${test:literal}",
  ].join("\n"));
  const calls: string[] = [];
  const runner = {
    async run(argv: string[]) {
      const key = argv[1];
      calls.push(key);
      return key === "missing"
        ? { ok: false as const, reason: "exit", exitCode: 1 }
        : { ok: true as const, stdout: key === "empty" ? "\n" : key === "literal" ? "${test:missing}" : "secret" };
    },
  };
  const processEnv: Record<string, string> = {};
  const { parsed } = await config({
    path: file, processEnv, required: ["REQUIRED", "EMPTY", "EMPTY_LOOKUP", "LITERAL"], runner, warn: () => {},
  });
  assert.equal(parsed.PARTIAL, "");
  assert.equal(parsed.UNKNOWN, "");
  assert.equal(parsed.EMPTY, "");
  assert.equal(parsed.EMPTY_LOOKUP, "");
  assert.equal(parsed.LITERAL, "${test:missing}");
  assert.deepEqual(processEnv, parsed);
  assert.equal(calls.filter(key => key === "missing").length, 1);
});

test("required failures aggregate names without writing any environment values", async t => {
  const file = await envFile(t, "GOOD=updated\nA=${test:secret-key}\nB=${unknown:key}\n");
  const processEnv = { GOOD: "existing" };
  await assert.rejects(config({
    path: file, processEnv, override: true, required: ["A", "B", "ABSENT"],
    warn: () => {},
  }), error => {
    assert(error instanceof WorkbenchConfigError);
    assert.deepEqual(error.missing, ["A", "B", "ABSENT"]);
    for (const name of ["A", "B", "ABSENT"]) assert.match(error.message, new RegExp(`\\b${name}\\b`));
    assert.doesNotMatch(error.message, /secret-key|updated|existing/);
    return true;
  });
  assert.deepEqual(processEnv, { GOOD: "existing" });
});

/** `down` is temporarily unavailable, `unset` is permanently absent, `up:N` answers after N unavailable attempts. */
function storeRunner() {
  const calls: string[] = [];
  const attempts = new Map<string, number>();
  return {
    calls,
    async run(argv: string[]) {
      const key = argv[1]!;
      calls.push(key);
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      const recoversAfter = key.startsWith("up:") ? Number(key.slice(3)) : null;
      if (key === "down" || (recoversAfter !== null && attempt <= recoversAfter)) {
        return { ok: false as const, reason: "exit", exitCode: STORE_UNAVAILABLE_EXIT_CODE };
      }
      if (key === "unset") return { ok: false as const, reason: "exit", exitCode: 1 };
      return { ok: true as const, stdout: "secret\n" };
    },
  };
}

function countingDelay() {
  const waits: number[] = [];
  return { waits, delay: async (milliseconds: number) => { waits.push(milliseconds); } };
}

async function rejectsWith(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof WorkbenchConfigError);
    return error;
  }
  assert.fail("config resolved");
}

test("store lookup failures reject with their reasons and only temporary unavailability is retryable", async t => {
  const file = await envFile(t, "WB_STORES=test: lookup {key}\nDOWN=${test:down}\nUNSET=${test:unset}\nUNKNOWN=${unknown:key}\n");
  const runner = storeRunner();
  const processEnv: Record<string, string> = {};
  const down = await rejectsWith(config({ path: file, processEnv, runner, required: ["DOWN"] }));
  assert.deepEqual(down.lookupFailures, [{ name: "DOWN", store: "test", reason: "exit", exitCode: STORE_UNAVAILABLE_EXIT_CODE }]);
  assert.equal(down.retryable, true);
  assert.match(down.message, /DOWN \(test exited with 75\)/);
  assert.deepEqual(processEnv, {});
  for (const required of [["DOWN", "ABSENT"], ["DOWN", "UNSET"], ["UNKNOWN"]]) {
    assert.equal((await rejectsWith(config({ path: file, processEnv, runner, required }))).retryable, false);
  }
  const unknown = await rejectsWith(config({ path: file, processEnv, runner, required: ["UNKNOWN"] }));
  assert.deepEqual(unknown.lookupFailures, [{ name: "UNKNOWN", store: "unknown", reason: "unknown-store" }]);
  assert.deepEqual(processEnv, {});
});

test("storeWaitMs retries only unavailable lookups until the store answers", async t => {
  const file = await envFile(t, "WB_STORES=test: lookup {key}\nLATE=${test:up:2}\nREADY=${test:ready}\n");
  const runner = storeRunner();
  const { waits, delay } = countingDelay();
  const warnings: string[] = [];
  const processEnv: Record<string, string> = {};
  await config({ path: file, processEnv, runner, delay, storeWaitMs: 10_000, required: ["LATE", "READY"], warn: message => warnings.push(message) });
  assert.deepEqual(processEnv, { WB_STORES: "test: lookup {key}", LATE: "secret", READY: "secret" });
  assert.equal(waits.length, 2);
  assert.equal(runner.calls.filter(key => key === "ready").length, 1);
  assert.equal(warnings.length, 1);
});

test("storeWaitMs never waits for permanent failures and gives up with a retryable error", async t => {
  const unset = await envFile(t, "WB_STORES=test: lookup {key}\nUNSET=${test:unset}\n");
  const down = await envFile(t, "WB_STORES=test: lookup {key}\nDOWN=${test:down}\n");
  const { waits, delay } = countingDelay();
  await rejectsWith(config({ path: unset, processEnv: {}, runner: storeRunner(), delay, storeWaitMs: 10_000, required: ["UNSET"] }));
  assert.equal(waits.length, 0);
  const runner = storeRunner();
  const exhausted = await rejectsWith(config({ path: down, processEnv: {}, runner, delay, storeWaitMs: 2_500, required: ["DOWN"] }));
  assert.equal(exhausted.retryable, true);
  assert.equal(waits.length, 3);
  assert.equal(runner.calls.filter(key => key === "down").length, 4);
});

test("aborting during a store wait rejects without environment writes", async t => {
  const file = await envFile(t, "WB_STORES=test: lookup {key}\nDOWN=${test:down}\n");
  const controller = new AbortController();
  const reason = new Error("stopped");
  const delay = async (_milliseconds: number, signal?: AbortSignal) => {
    controller.abort(reason);
    signal?.throwIfAborted();
  };
  const processEnv: Record<string, string> = {};
  await assert.rejects(config({
    path: file, processEnv, runner: storeRunner(), delay, signal: controller.signal, storeWaitMs: 10_000, required: ["DOWN"],
  }), error => error === reason);
  assert.deepEqual(processEnv, {});
});

test("optional mode requires other dotenv names and fills explicitly absent optional names", async t => {
  const file = await envFile(t, "GOOD=value\nA=${unknown:key}\nB=${unknown:other}\nEMPTY=\n");
  const processEnv: Record<string, string> = {};
  await assert.rejects(config({ path: file, processEnv, optional: ["A"], warn: () => {} }), /\bB\b/);
  assert.deepEqual(processEnv, {});
  const { parsed } = await config({ path: file, processEnv, optional: ["A", "B", "ABSENT"], warn: () => {} });
  assert.deepEqual(parsed, { GOOD: "value", A: "", B: "", EMPTY: "", ABSENT: "" });
  assert.deepEqual(processEnv, parsed);
});

test("empty policy lists select opposite defaults and existing environment values obey override", async t => {
  const file = await envFile(t, "KEY=${unknown:key}\n");
  assert.equal((await config({ path: file, processEnv: {}, required: [], warn: () => {} })).parsed.KEY, "");
  await assert.rejects(config({ path: file, processEnv: {}, optional: [], warn: () => {} }), /\bKEY\b/);
  for (const existing of ["existing", ""]) {
    const processEnv = { KEY: existing };
    await config({ path: file, processEnv, required: ["KEY"], warn: () => {} });
    assert.equal(processEnv.KEY, existing);
    await assert.rejects(config({
      path: file, processEnv, override: true, required: ["KEY"], warn: () => {},
    }), /\bKEY\b/);
    assert.equal(processEnv.KEY, existing);
  }
});

test("malformed store definitions follow missing policy without treating plain values as missing", async t => {
  const file = await envFile(t, 'WB_STORES=invalid\nKEY=${wb:key}\nPLAIN=value\n');
  const { parsed } = await config({ path: file, processEnv: {}, required: ["PLAIN"], warn: () => {} });
  assert.equal(parsed.KEY, "");
  assert.equal(parsed.PLAIN, "value");
  await assert.rejects(config({ path: file, processEnv: {}, optional: [], warn: () => {} }), /\bKEY\b/);
});

test("policy rejects invalid lists before lookups and leaves the target unchanged", async t => {
  const file = await envFile(t, "KEY=${wb:key}\n");
  let calls = 0;
  const runner = { async run() { calls++; return { ok: true as const, stdout: "value" }; } };
  for (const policy of [{ required: [], optional: [] }, { required: "KEY" }, { optional: [null] }]) {
    const processEnv = {};
    // @ts-expect-error -- invalid policy lists reject at runtime
    await assert.rejects(config({ path: file, processEnv, runner, ...policy }), TypeError);
    assert.deepEqual(processEnv, {});
  }
  assert.equal(calls, 0);
});

test("required names can come only from the environment while file read errors retain their contract", async t => {
  const file = await envFile(t, "");
  const processEnv = { KEY: "" };
  const result = await config({ path: `${file}.missing`, processEnv, required: ["KEY"] });
  assert(result.error);
  assert.deepEqual(result.parsed, {});
  await assert.rejects(config({ path: `${file}.missing`, processEnv: {}, required: ["KEY"] }), /\bKEY\b/);
});

test("undefined target entries are missing, not existing values that block population", async t => {
  const file = await envFile(t, "GOOD=value\nOPTIONAL=${unknown:key}\n");
  const processEnv: Record<string, string | undefined> = { GOOD: undefined, OPTIONAL: undefined, ABSENT: undefined };
  await config({ path: file, processEnv, optional: ["OPTIONAL", "ABSENT"] });
  assert.deepEqual(processEnv, { GOOD: "value", OPTIONAL: "", ABSENT: "" });
});

test("default fallback emits no warnings for failed lookups or invalid store definitions", async t => {
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (message: string) => { warnings.push(message); });
  const runner = { async run() { return { ok: false as const, reason: "missing-command" }; } };
  for (const definitions of ["wb: missing-command {key}", "invalid"]) {
    const file = await envFile(t, `WB_STORES=${definitions}\nKEY=\${wb:key}\nPLAIN=value\n`);
    const processEnv: Record<string, string> = {};
    const { parsed } = await config({ path: file, processEnv, runner });
    assert.equal(parsed.KEY, "${wb:key}");
    assert.equal(processEnv.PLAIN, "value");
  }
  assert.deepEqual(warnings, []);
});
