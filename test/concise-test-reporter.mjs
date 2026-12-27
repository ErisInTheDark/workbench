/*
 * Exports:
 * - default conciseTestReporter: report each failure once with its file's diagnostics, and slow tests; fail the run on
 *   uncaptured output.
 */
import { inspect } from "node:util";
import { stripTerminalStyle } from "../shared/process/terminal-style.ts";

const FAILURE_ENTRY_LIMIT = 6_000;
const FAILURE_TOTAL_LIMIT = 16_000;
const NOISE_ENTRY_LIMIT = 4_000;
const NOISE_TOTAL_LIMIT = 16_000;
const SLOW_TEST_LIMIT = 20;
const SLOW_TEST_THRESHOLD_MS = 1_000;

function duration(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function location(data) {
  return typeof data?.file === "string" ? data.file : "unknown file";
}

function testName(data) {
  return typeof data?.name === "string" ? data.name : "unnamed test";
}

const STACK_FRAME = /^\s+at /u;
/** The counts node closes every run with. */
const RUN_SUMMARY = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d+(\.\d+)?$/u;

function messageLocation(location) {
  return typeof location?.file === "string" ? `${location.file}:${location.line}:${location.column}: ` : "";
}

function isBuildMessage(value) {
  return typeof value?.text === "string" && (value.notes === undefined || Array.isArray(value.notes));
}

/** A bundler build failure's location excerpts carry plugin stacks, so each error and note reports as one line. */
function buildFailureText(error) {
  const lines = [String(error.message).split("\n", 1)[0]];
  for (const message of error.errors) {
    const plugin = typeof message.pluginName === "string" && message.pluginName ? `[plugin: ${message.pluginName}] ` : "";
    lines.push(`${messageLocation(message.location)}${plugin}${message.text}`);
    for (const note of message.notes ?? []) if (typeof note?.text === "string") lines.push(`  ${messageLocation(note.location)}${note.text}`);
  }
  return lines.join("\n");
}

/**
 * The runner wraps a test's own failure, whose message and stack it repeats, so the wrapped error reports alone. An
 * assertion's stack already leads with its diff, which its actual and expected fields would print twice more.
 */
function errorText(data) {
  let error = data?.details?.error ?? data?.error;
  if (error instanceof Error && error.code === "ERR_TEST_FAILURE" && error.cause instanceof Error) error = error.cause;
  const text = error instanceof Error && error.name === "AssertionError" ? error.stack ?? error.message
    : Array.isArray(error?.errors) && error.errors.length > 0 && error.errors.every(isBuildMessage) ? buildFailureText(error)
    : typeof error === "string" ? error : inspect(error, { colors: false, depth: 6 });
  return stripTerminalStyle(text);
}

function boundedNoise(message, remaining) {
  const text = String(message ?? "").trimEnd();
  const limit = Math.max(0, Math.min(NOISE_ENTRY_LIMIT, remaining));
  if (text.length <= limit) return { omitted: 0, text };
  return { omitted: text.length - limit, text: text.slice(0, limit) };
}

function boundedFailure(message, remaining) {
  const text = String(message ?? "").trimEnd();
  const limit = Math.max(0, Math.min(FAILURE_ENTRY_LIMIT, remaining));
  if (text.length <= limit) return { omitted: 0, text };
  if (limit === 0) return { omitted: text.length, text: "" };
  const headLength = Math.ceil(limit * 0.75);
  const tailLength = limit - headLength;
  return {
    omitted: text.length - limit,
    text: tailLength > 0 ? `${text.slice(0, headLength)}\n...\n${text.slice(-tailLength)}` : text.slice(0, headLength),
  };
}

function summaryLine(counts, elapsedMs) {
  return `Tests: ${counts.tests} | Pass: ${counts.pass} | Fail: ${counts.fail} | Skip: ${counts.skip} | Duration: ${elapsedMs.toFixed(1)}ms`;
}

export default async function* conciseTestReporter(source) {
  const startedAt = performance.now();
  const activeByFile = new Map();
  const noise = [];
  const slow = [];
  /** A shared failure, such as a failed before hook, fails every test with the same text: its details print once. */
  const reported = new Map();
  /** Diagnostics held per file until it fails; null once it has, so later ones print at once. */
  const diagnosticsByFile = new Map();
  const counts = { fail: 0, pass: 0, skip: 0, tests: 0 };
  let failureCharacters = 0;
  const diagnostic = (file, message) => {
    const bounded = boundedFailure(message, FAILURE_TOTAL_LIMIT - failureCharacters);
    failureCharacters += bounded.text.length;
    const truncation = bounded.omitted > 0 ? `\n[truncated ${bounded.omitted} diagnostic characters]` : "";
    return `DIAGNOSTIC ${file}\n${stripTerminalStyle(bounded.text)}${truncation}\n`;
  };
  let omittedNoiseCharacters = 0;
  let omittedNoiseEntries = 0;
  let noiseCharacters = 0;
  let hasOutput = false;

  for await (const event of source) {
    const data = event.data ?? {};
    if (event.type === "test:start") activeByFile.set(location(data), testName(data));
    if (event.type === "test:pass" || event.type === "test:fail") {
      counts.tests += 1;
      const elapsed = duration(data.details?.duration_ms ?? data.duration_ms);
      if (elapsed >= SLOW_TEST_THRESHOLD_MS) slow.push({ elapsed, file: location(data), name: testName(data) });
      if (event.type === "test:fail") {
        counts.fail += 1;
        const text = errorText(data);
        // A shared fixture throws one error from each test's own call site, so its stack frames never decide sameness.
        const sameness = text.split("\n").filter(line => !STACK_FRAME.test(line)).join("\n");
        const firstReport = reported.get(sameness);
        const header = `FAIL ${location(data)} :: ${testName(data)} (${elapsed.toFixed(1)}ms)\n`;
        if (firstReport) yield `${header}[same failure as ${firstReport}]\n`;
        else {
          reported.set(sameness, `${location(data)} :: ${testName(data)}`);
          const bounded = boundedFailure(text, FAILURE_TOTAL_LIMIT - failureCharacters);
          failureCharacters += bounded.text.length;
          const truncation = bounded.omitted > 0 ? `\n[truncated ${bounded.omitted} failure characters]` : "";
          yield `${header}${bounded.text}${truncation}\n`;
        }
        // A passing file's diagnostics are its own reports; a failing file's may be the only account of why it failed.
        for (const message of diagnosticsByFile.get(location(data)) ?? []) yield diagnostic(location(data), message);
        diagnosticsByFile.set(location(data), null);
      } else if (data.skip !== undefined || data.todo !== undefined) counts.skip += 1;
      else counts.pass += 1;
      if (activeByFile.get(location(data)) === testName(data)) activeByFile.delete(location(data));
    }
    // Node reports errors raised after a test ended only as diagnostics; the file then fails with no detail of its own.
    if (event.type === "test:diagnostic" && !RUN_SUMMARY.test(String(data.message ?? ""))) {
      const pending = diagnosticsByFile.get(location(data));
      if (pending === null) yield diagnostic(location(data), data.message);
      else diagnosticsByFile.set(location(data), [...pending ?? [], data.message]);
    }
    if (event.type === "test:stdout" || event.type === "test:stderr") {
      if (String(data.message ?? "").length > 0) hasOutput = true;
      const file = location(data);
      const remaining = NOISE_TOTAL_LIMIT - noiseCharacters;
      if (remaining <= 0) {
        omittedNoiseCharacters += String(data.message ?? "").trimEnd().length;
        omittedNoiseEntries += 1;
        continue;
      }
      const bounded = boundedNoise(data.message, remaining);
      noiseCharacters += bounded.text.length;
      if (bounded.text || bounded.omitted > 0) noise.push({
        file,
        message: bounded.text,
        omitted: bounded.omitted,
        stream: event.type === "test:stderr" ? "stderr" : "stdout",
        test: typeof data.name === "string" ? data.name : activeByFile.get(file),
      });
    }
  }

  if (counts.fail > 0) {
    yield `\nFAILURES (${counts.fail})\n`;
    if (failureCharacters >= FAILURE_TOTAL_LIMIT) yield `[additional failure details omitted after ${FAILURE_TOTAL_LIMIT} characters]\n`;
  }
  if (noise.length > 0) {
    yield `\nNOISE (${noise.length})\n`;
    for (const entry of noise) {
      const owner = entry.test ? ` :: ${entry.test}` : "";
      const truncation = entry.omitted > 0 ? `\n[truncated ${entry.omitted} characters]` : "";
      yield `${entry.stream.toUpperCase()} ${entry.file}${owner}\n${entry.message}${truncation}\n`;
    }
    if (omittedNoiseEntries > 0) {
      yield `[omitted ${omittedNoiseEntries} additional noise ${omittedNoiseEntries === 1 ? "entry" : "entries"} totaling ${omittedNoiseCharacters} characters after ${NOISE_TOTAL_LIMIT} retained characters]\n`;
    }
  }
  const selectedSlow = slow.sort((left, right) => right.elapsed - left.elapsed).slice(0, SLOW_TEST_LIMIT);
  if (selectedSlow.length > 0) {
    yield `\nSLOW TESTS >= ${SLOW_TEST_THRESHOLD_MS}ms (top ${selectedSlow.length})\n`;
    for (const entry of selectedSlow) yield `${entry.elapsed.toFixed(1)}ms ${entry.file} :: ${entry.name}\n`;
  }
  yield `\n${summaryLine(counts, performance.now() - startedAt)}\n`;
  if (hasOutput) {
    process.exitCode ||= 1;
    yield "Run failed: uncaptured test output. Capture expected output in its owning test.\n";
  }
}
