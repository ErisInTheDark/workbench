/*
 * Exports:
 * - antigravityAcpArgs: `agy acp` as Google's ACP docs and t3code launch it, logging under the data root.
 * - antigravityEnvironment: the user's environment plus the Workbench view home and the caller identity `wb` hooks read.
 * - runAntigravityCommand: run one non-ACP `agy` subcommand from the allow-list and collect its output.
 * - ANTIGRAVITY_SIGNED_OUT: the hint a turn fails with when agy has no login.
 * - authenticateAntigravity: authenticate a fresh `agy acp` process before it opens a session, never opening a browser.
 */
import { execFile } from "node:child_process";
import os from "node:os";
import type AcpClient from "./acp-protocol";
import { AGY_CLI_SEAMS, type AcpInitializeResponse } from "./acp-protocol";
import type { AntigravityProcess } from "./AntigravitySessionHost";

export const ANTIGRAVITY_SIGNED_OUT = "Antigravity is signed out. Sign in from Settings › Agents › Providers.";

/**
 * agy refuses `session/new` until the process has authenticated, so every process authenticates first, as t3code does: with the
 * API key agy's environment carries, else the cached Google login. A sign-in link means there is none, so this fails rather than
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

export function antigravityAcpArgs(logFile: string) {
  return ["acp", "--log-file", logFile];
}

export function antigravityEnvironment(input: { geminiHome: string; threadId?: string | null }): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GEMINI_HOME: input.geminiHome,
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
