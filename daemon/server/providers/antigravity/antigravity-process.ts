/*
 * Exports:
 * - antigravityAcpArgs: `agy acp` as Google's ACP docs and t3code launch it, logging under the data root, on a Workbench view home.
 * - antigravityEnvironment: the user's environment without Google credentials or agy switches, plus no auto update, the caller
 *   identity `wb` hooks read and, for the offline scenario only, its fake model.
 * - runAntigravityCommand: run one non-ACP `agy` subcommand from the allow-list and collect its output.
 * - ANTIGRAVITY_SIGNED_OUT: the hint a turn fails with when agy has no login.
 * - authenticateAntigravity: authenticate a fresh `agy acp` process before it opens a session, never opening a browser.
 */
import { execFile } from "node:child_process";
import os from "node:os";
import type AcpClient from "./acp-protocol";
import { AGY_ACP_FLAGS, AGY_CLI_SEAMS, type AcpInitializeResponse } from "./acp-protocol";
import type { AntigravityProcess } from "./AntigravitySessionHost";

export const ANTIGRAVITY_SIGNED_OUT = "Antigravity is signed out. Sign in from Settings › Agents › Providers.";

/**
 * agy refuses `session/new` until the process has authenticated, so every process authenticates first, as t3code does: with the
 * API key agy's environment carries (only the fake model's), else the cached Google login. A sign-in link means there is none, so this fails rather than
 * open a browser mid-turn.
 */
export async function authenticateAntigravity(
  client: AcpClient, process: Pick<AntigravityProcess, "onAuthorizationUrl">, env: NodeJS.ProcessEnv,
  initialized: AcpInitializeResponse, signal: AbortSignal,
) {
  const methodId = env.GEMINI_API_KEY?.trim() ? "gemini-api-key" : "oauth-personal";
  if (initialized.authMethods && !initialized.authMethods.some(method => method.id === methodId)) {
    throw new Error(`This Antigravity build offers no ${methodId} sign-in.`);
  }
  const link = new AbortController();
  const remove = process.onAuthorizationUrl(() => link.abort(new Error(ANTIGRAVITY_SIGNED_OUT)));
  try {
    await client.authenticate(methodId, AbortSignal.any([signal, link.signal]));
  } catch (error) {
    throw link.signal.aborted ? link.signal.reason : error;
  } finally {
    remove();
  }
}

/** `agy acp` reads its home only from `--gemini-dir`, never GEMINI_HOME; without one it runs on the user's own `~/.gemini`. */
export function antigravityAcpArgs(input: { logFile: string; geminiDir?: string }) {
  const flag = (name: keyof typeof AGY_ACP_FLAGS, value: string) => [name, value];
  return ["acp", ...flag("--log-file", input.logFile), ...(input.geminiDir ? flag("--gemini-dir", input.geminiDir) : [])];
}

/**
 * Google credentials, projects and agy switches t3code keeps from inheriting (antigravityAuthSupport.ts `removedEnvironmentKeys`):
 * a stray `GEMINI_API_KEY` would move agy onto API billing, and the rest would steer its sign-in or runtime.
 */
const INHERITED_KEYS_REMOVED: ReadonlySet<string> = new Set([
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH", "GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE", "BROWSER", "PYTHONUNBUFFERED", "ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME",
  // Read only by agy's documented custom-endpoint mode, which only the fake model below may select.
  "GOOGLE_GEMINI_BASE_URL",
]);

/** `test:thread --antigravity=fake` points agy at its fake model through agy's documented API-key mode. */
const FAKE_MODEL_ENV = "WORKBENCH_ANTIGRAVITY_FAKE_MODEL";

export function antigravityEnvironment(
  input: { threadId?: string | null } = {}, inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(inherited).filter(([key]) => !INHERITED_KEYS_REMOVED.has(key.toUpperCase())));
  const fakeModel = inherited[FAKE_MODEL_ENV]?.trim();
  return {
    ...kept,
    ...(fakeModel ? {
      GEMINI_API_KEY: "workbench-fake-model", GOOGLE_GEMINI_BASE_URL: fakeModel, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    } : {}),
    // The runtime is pinned and sha256-checked; agy must not replace it (t3code sets the same).
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    // The `wb` launcher forwards these, so agy's claim hook and shell `wb` commands act for this thread.
    WORKBENCH_HARNESS: "antigravity",
    ...(input.threadId ? { WORKBENCH_THREAD_ID: input.threadId } : {}),
  };
}

export type AntigravityCommandResult = { exitCode: number; stdout: string; stderr: string };

/** Resolves with the exit code instead of rejecting, since `agy usage` reports a signed-out account through it. */
export function runAntigravityCommand(
  executable: string, command: keyof typeof AGY_CLI_SEAMS, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal,
) {
  if (!AGY_CLI_SEAMS[command].enabled) throw new Error(`agy ${command} is not an enabled seam.`);
  return new Promise<AntigravityCommandResult>((resolve, reject) => {
    execFile(executable, [...args, command, ...(command === "usage" ? ["--json"] : [])], {
      cwd: os.homedir(), env, signal, windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (error && typeof code !== "number") { reject(error); return; }
      resolve({ exitCode: typeof code === "number" ? code : 0, stdout, stderr });
    });
  });
}
