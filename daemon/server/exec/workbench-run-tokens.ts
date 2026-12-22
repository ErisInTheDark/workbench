/*
 * Exports:
 * - WORKBENCH_RUN_TOKEN_ENV: environment variable carrying a Workbench-run command's token to the wb CLI it calls.
 * - WORKBENCH_RUN_TOKEN_FORM_FIELD: wb CLI request field forwarding that token.
 * - issueWorkbenchRunToken: issue a token proving one command is Workbench's own run as a thread, live until released.
 * - isWorkbenchRunToken: whether a token is live and was issued for that thread.
 */
import { randomUUID } from "node:crypto";

export const WORKBENCH_RUN_TOKEN_ENV = "WORKBENCH_RUN_TOKEN";
export const WORKBENCH_RUN_TOKEN_FORM_FIELD = "runToken";

// Process state so a run started before a scoped reload still verifies after it.
const PROCESS_STATE_KEY = Symbol.for("workbench.runTokens.v1");

function readTokens() {
  let tokens = Reflect.get(globalThis, PROCESS_STATE_KEY) as Map<string, string> | undefined;
  if (!tokens) {
    tokens = new Map();
    Reflect.set(globalThis, PROCESS_STATE_KEY, tokens);
  }
  return tokens;
}

export function issueWorkbenchRunToken(threadId: string) {
  const token = randomUUID();
  const tokens = readTokens();
  tokens.set(token, threadId);
  return { token, release: () => { tokens.delete(token); } };
}

export function isWorkbenchRunToken(token: string | null | undefined, threadId: string) {
  return !!token && readTokens().get(token) === threadId;
}
