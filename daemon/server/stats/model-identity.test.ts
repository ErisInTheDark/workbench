/*
 * No production exports. Node tests protect which provider ids count as one model and which stay distinct.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { modelIdentity, modelVariant } from "./model-identity.ts";

test("source namespaces, casing, context tags and snapshot suffixes name the same model", () => {
  for (const [spelling, identity] of [
    ["synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", "deepseek-v4.1-flash"],
    ["commandcode/deepseek/deepseek-v4.1-flash", "deepseek-v4.1-flash"],
    [" opencode-go/deepseek-v4.1-flash ", "deepseek-v4.1-flash"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4-5"],
    ["gpt-4o-2024-08-06", "gpt-4o"],
    ["qwen3-coder-2507", "qwen3-coder"],
    ["claude-opus-4-5@20251101", "claude-opus-4-5"],
    ["claude-sonnet-4-6[1m]", "claude-sonnet-4-6"],
    ["codex-mini-latest", "codex-mini"],
    ["opendesign-go/deepseek-v4.1-flash-eco", "deepseek-v4.1-flash"],
  ]) assert.equal(modelIdentity(spelling!), identity, spelling);
});

test("a variant merges into its model only where its own provider declares it, staying readable for plans", () => {
  assert.equal(modelVariant("opendesign-go/DeepSeek-V4.1-Flash-Eco"), "deepseek-v4.1-flash-eco");
  assert.equal(modelVariant("opendesign-go/deepseek-v4.1-flash"), null);
  assert.equal(modelIdentity("elsewhere/deepseek-v4.1-flash-eco"), "deepseek-v4.1-flash-eco");
  assert.equal(modelVariant("deepseek-v4.1-flash-eco"), null);
});

test("different versions and variants stay different models", () => {
  for (const [left, right] of [
    ["deepseek-v4-flash", "deepseek-v4.1-flash"],
    ["claude-opus-4", "claude-opus-4-5"],
    ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
    ["gemini-2.0-flash-001", "gemini-2.0-flash"],
  ]) assert.notEqual(modelIdentity(left!), modelIdentity(right!), `${left} / ${right}`);
});
