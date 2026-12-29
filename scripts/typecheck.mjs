/*
 * Exports:
 * - typecheckProjects: maps each public filter flag to the TypeScript project configs it checks.
 * - selectTypecheckConfigs: resolves filter flags to unique configs; no flags selects every project.
 * - boundTypecheckOutput: keep every diagnostic's header, chain ends, code frame and related locations, trimming inferred-type essays.
 * - summarizeTypecheckDiagnostics: retains bounded unique compiler diagnostics across project runs.
 * - runProjectTypechecks: runs selected compiler projects, through an arc tree overlay when one holds paths, rechecking a
 *   project once when other threads claimed paths during its check, and preserves failure after the complete sequence.
 * Run directly, it first regenerates stale Codex app-server types.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import WorkbenchArcTree from "../package/WorkbenchArcTree.mjs";
import { ensureCodexTypes } from "./codex-types.mjs";
import { stripTerminalStyle } from "../shared/process/terminal-style.ts";

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), "..");
const tscPath = path.join(projectRoot, "node_modules", "typescript", "bin", "tsc");

export const typecheckProjects = {
  app: ["app/tsconfig.json"],
  cli: ["cli/tsconfig.json"],
  daemon: ["daemon/tsconfig.typecheck.json", "daemon/host/tsconfig.json"],
  host: ["daemon/host/tsconfig.json"],
  package: ["package/tsconfig.json"],
  shared: ["shared/tsconfig.json"],
  test: ["test/tsconfig.typecheck.json"],
};

export function selectTypecheckConfigs(args) {
  const projectNames = Object.keys(typecheckProjects);
  const { values } = parseArgs({
    args,
    strict: true,
    options: Object.fromEntries(projectNames.map((name) => [name, { type: "boolean" }])),
  });
  const selected = projectNames.filter((name) => values[name]);
  const names = selected.length > 0 ? selected : projectNames;
  return [...new Set(names.flatMap((name) => typecheckProjects[name]))];
}

/** Long enough for a message with a short type; a schema-inferred type is cut in the middle so both of its ends survive. */
const LINE_HEAD = 200;
const LINE_TAIL = 100;
/** TS elaborates a mismatch outside-in; the first line names it and the last lines name the field that actually differs. */
const CHAIN_TAIL = 3;
const HEADER = /^\S.*(?::\d+:\d+ - |\(\d+,\d+\): )(?:error|warning) TS\d+:/u;
const RELATED = /^\s+\S.*:\d+:\d+ - /u;

function boundLine(line) {
  const visible = stripTerminalStyle(line);
  if (visible.length <= LINE_HEAD + LINE_TAIL) return line;
  return `${visible.slice(0, LINE_HEAD)} … (${visible.length - LINE_HEAD - LINE_TAIL} chars) … ${visible.slice(-LINE_TAIL)}`;
}

/**
 * Schema-inferred types make one diagnostic hundreds of KB. Each diagnostic keeps its located header, the first and
 * last lines of its message chain, its code frame and its related locations; only middle elaborations and the middles
 * of over-long lines go, and the output says how much went.
 */
export function boundTypecheckOutput(output) {
  const bounded = [];
  let chain = null;
  const flushChain = () => {
    if (!chain) return;
    const hidden = chain.length - 1 - CHAIN_TAIL;
    const kept = hidden > 0 ? [chain[0], `  … ${hidden} more elaboration line${hidden === 1 ? "" : "s"}`, ...chain.slice(-CHAIN_TAIL)] : chain;
    bounded.push(...kept.map(boundLine));
    chain = null;
  };
  for (const line of output.split(/\r?\n/u)) {
    const visible = stripTerminalStyle(line);
    if (HEADER.test(visible)) {
      flushChain();
      bounded.push(boundLine(line));
      chain = [];
    } else if (chain && /^\s+\S/u.test(visible) && !RELATED.test(visible)) {
      chain.push(line);
    } else {
      flushChain();
      bounded.push(boundLine(line));
    }
  }
  flushChain();
  return bounded.join("\n");
}

function runCompiler(configPath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tscPath, "--noEmit", "--pretty", "--project", configPath], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk) => { errors += chunk.toString(); });
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, output: boundTypecheckOutput(output), errors });
    };
    child.once("error", (error) => {
      console.error(`Unable to start local TypeScript for ${configPath}: ${error.message}`);
      finish(1);
    });
    child.once("exit", (code) => finish(code ?? 1));
  });
}

export function summarizeTypecheckDiagnostics(outputs, limit = 100) {
  const diagnostics = [];
  const seen = new Set();
  for (const output of outputs) {
    for (const line of output.split(/\r?\n/u)) {
      if (!/error TS\d+:/u.test(line) || seen.has(line)) continue;
      seen.add(line);
      diagnostics.push(line);
      if (diagnostics.length === limit) return diagnostics;
    }
  }
  return diagnostics;
}

/** The compiler over an arc tree overlay; an unusable TypeScript API falls back to the plain compiler, saying so. */
async function runOverlayCompiler(configPath, overlay) {
  try {
    const { typecheckWithArcOverlay } = await import("../test/arc-overlay/arc-overlay-typecheck.ts");
    const result = typecheckWithArcOverlay(projectRoot, configPath, overlay);
    return { ...result, output: boundTypecheckOutput(result.output), errors: "" };
  } catch (error) {
    console.error(`arc overlay typecheck failed (${error instanceof Error ? error.message : String(error)}); checking ${configPath} with plain tsc, including other threads' live edits.`);
    return await runCompiler(configPath);
  }
}

async function checkConfig(configPath, overlay) {
  return overlay && !overlay.isEmpty ? await runOverlayCompiler(configPath, overlay) : await runCompiler(configPath);
}

export async function runProjectTypechecks(configPaths, overlay = null) {
  let failed = false;
  const outputs = [];
  for (const configPath of configPaths) {
    let result = await checkConfig(configPath, overlay);
    // The check may have read paths other threads claimed meanwhile from disk; once taken in, they check as held.
    if (overlay?.syncClaims()) {
      process.stdout.write(`${configPath}: rechecking with paths other threads claimed during the check\n`);
      result = await checkConfig(configPath, overlay);
    }
    // Colour only helps a terminal; captured output (agents, CI) would pay for every escape code.
    const plain = stripTerminalStyle(result.output);
    const shown = process.stdout.isTTY ? result.output : plain;
    if (shown.trim()) process.stdout.write(`${shown.trimEnd()}\n`);
    if (result.errors) process.stderr.write(result.errors);
    const passed = result.code === 0;
    const status = passed ? "\x1b[32mpass\x1b[0m" : "\x1b[31mfail\x1b[0m";
    process.stdout.write(`${configPath}: ${status}\n`);
    // Colour codes split `error TS…` in pretty output, so the summary reads the plain text.
    outputs.push(plain);
    failed ||= !passed;
  }
  // A terminal scrolls the pretty output away, so it gets a summary; captured output already holds every diagnostic once.
  const summary = process.stdout.isTTY ? summarizeTypecheckDiagnostics(outputs) : [];
  if (summary.length > 0) process.stderr.write(`\nTypecheck diagnostics:\n${summary.join("\n")}\n`);
  return failed ? 1 : 0;
}

/** Agent runs check other threads' held paths as the caller's arc tree has them; other runs read the filesystem. */
async function loadArcOverlay() {
  return await WorkbenchArcTree.load({ cwd: projectRoot, warn: (line) => process.stdout.write(`${line}\n`) });
}

function selectCliConfigs() {
  try {
    return selectTypecheckConfigs(process.argv.slice(2));
  } catch (error) {
    const flags = Object.keys(typecheckProjects).map((name) => `[--${name}]`).join(" ");
    console.error(`${error instanceof Error ? error.message : String(error)}\nUsage: pnpm typecheck ${flags}; no flags checks every project.`);
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const configPaths = selectCliConfigs();
  if (configPaths === null) process.exitCode = 1;
  else void ensureCodexTypes().then(() => loadArcOverlay()).then(async (overlay) => await runProjectTypechecks(configPaths, overlay)).then(
    (exitCode) => { process.exitCode = exitCode; },
    (error) => {
      console.error(`Workbench typecheck runner failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}
