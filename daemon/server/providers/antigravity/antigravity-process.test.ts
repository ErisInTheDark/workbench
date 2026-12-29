/*
 * No production exports. Tests protect agy's environment: the user's Google credentials and agy switches never reach a
 * Workbench-spawned agy (so it signs in with its own login, never API billing), auto update stays off, and only the offline
 * scenario's fake model gives it an API key.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { antigravityEnvironment } from "./antigravity-process";

const inherited = {
  PATH: "/bin", gemini_api_key: "user-key", GOOGLE_API_KEY: "user-key", GOOGLE_CLOUD_PROJECT: "user-project",
  GOOGLE_GEMINI_BASE_URL: "https://elsewhere.example", AGY_CLI_DISABLE_AUTO_UPDATE: "false", GEMINI_HOME: "/real",
};

test("the user's Google credentials and agy switches never reach agy", () => {
  const env = antigravityEnvironment({ geminiHome: "/view", threadId: "thread" }, inherited);
  assert.equal(env.PATH, "/bin");
  for (const key of ["gemini_api_key", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_GEMINI_BASE_URL"]) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.GEMINI_HOME, "/view");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(env.WORKBENCH_THREAD_ID, "thread");
});

test("only the fake model gives agy an API key and endpoint", () => {
  const env = antigravityEnvironment({ geminiHome: "/view" }, { ...inherited, WORKBENCH_ANTIGRAVITY_FAKE_MODEL: "http://127.0.0.1:9" });
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:9");
  assert.ok(env.GEMINI_API_KEY && env.GEMINI_API_KEY !== "user-key");
});
