/*
 * Exports:
 * - default StoreCommandRunner: run one store lookup argv without a shell and report bounded, sanitised outcomes.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const MAX_DETAIL_LENGTH = 300;
// dxlint-ignore es-no-control-regex -- strip child terminal escapes
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/gu;
// dxlint-ignore es-no-control-regex -- collapse control and space runs
const CONTROL_OR_SPACE =/[\s\x00-\x1f\x7f]+/gu;
const NODE_RUNTIME_WARNING = /^\(node:\d+\) \w*Warning: |^\(Use `node --trace-\w+/u;
const PACKAGED_WB = path.join(path.dirname(fileURLToPath(import.meta.url)), "wb");
const DANGEROUS_ACCESS = "DANGEROUSLY_ACCESS_ENV_VARS";

/** One line of a failed lookup's own stderr explanation without node runtime warnings, or undefined when it wrote none. */
function stderrDetail(chunks) {
  const text = Buffer.concat(chunks).toString("utf8").replace(ANSI_ESCAPE, "")
    .split(/\r?\n/u).filter(line => !NODE_RUNTIME_WARNING.test(line.trim())).join(" ")
    .replace(CONTROL_OR_SPACE, " ").trim();
  if (!text) return undefined;
  return text.length > MAX_DETAIL_LENGTH ? `${text.slice(0, MAX_DETAIL_LENGTH - 3)}...` : text;
}

export default class StoreCommandRunner {
  constructor({ maxOutputBytes = MAX_OUTPUT_BYTES, packagedWb = PACKAGED_WB } = {}) {
    this.maxOutputBytes = maxOutputBytes;
    this.packagedWb = packagedWb;
  }

  /** Resolves `{ ok: true, stdout }` or `{ ok: false, reason, exitCode?, detail? }`; `detail` comes from stderr, never stdout. Rejects only when `signal` aborts. */
  async run(argv, { signal } = {}) {
    signal?.throwIfAborted();
    // `wb` means this package's own bootstrap so lookups work without PATH setup.
    const packaged = argv[0] === "wb";
    const [executable, ...args] = packaged
      ? [process.execPath, "--disable-warning=ExperimentalWarning", this.packagedWb, ...argv.slice(1)]
      : argv;
    return await new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        env: packaged ? { ...process.env, [DANGEROUS_ACCESS]: "1" } : process.env,
        shell: false,
        signal,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const chunks = [];
      const errors = [];
      let length = 0;
      let errorLength = 0;
      let overflow = false;
      child.stderr.on("data", chunk => {
        if (errorLength >= MAX_STDERR_BYTES) return;
        const kept = chunk.subarray(0, MAX_STDERR_BYTES - errorLength);
        errorLength += kept.length;
        errors.push(kept);
      });
      child.stdout.on("data", chunk => {
        if (overflow) return;
        length += chunk.length;
        if (length > this.maxOutputBytes) {
          overflow = true;
          child.kill();
          return;
        }
        chunks.push(chunk);
      });
      child.once("error", error => {
        if (signal?.aborted) reject(signal.reason);
        else resolve({ ok: false, reason: error.code === "ENOENT" ? "missing-command" : "spawn-failed" });
      });
      child.once("close", exitCode => {
        if (signal?.aborted) return reject(signal.reason);
        if (overflow) return resolve({ ok: false, reason: "output-limit" });
        if (exitCode !== 0) {
          const detail = stderrDetail(errors);
          return resolve({ ok: false, reason: "exit", exitCode, ...detail ? { detail } : {} });
        }
        resolve({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
      });
    });
  }
}
