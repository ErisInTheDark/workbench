/*
 * No production exports. Regression wards for turning amr-link's model listing into the chat models OpenCode serves.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readOpenDesignCatalogue } from "./opendesign-catalogue";

test("listed chat models keep their limits and input kinds; video models and unreadable rows drop out", () => {
  const models = readOpenDesignCatalogue({
    data: [
      {
        id: "deepseek-v4.1-flash-eco",
        architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
        metadata: { cost: "low", capability: "advanced", context_limit: 1_048_000, context_budget: 232_000 },
      },
      { id: "magi-2", architecture: { output_modalities: ["video"] } },
      { id: "seedance", kind: "video" },
      { name: "no id" },
    ],
  });
  assert.deepEqual(models, [
    { id: "deepseek-v4.1-flash-eco", name: "deepseek-v4.1-flash-eco", context: 1_048_000, output: 232_000, input: ["text", "image"] },
  ]);
});

test("a model without limits gets OpenCode's defaults, and an overstated output budget is capped", () => {
  const [bare, capped] = readOpenDesignCatalogue({
    data: [{ id: "brand-new-9" }, { id: "glm-5.3-flash", metadata: { context_limit: 1_048_000, context_budget: 232_000 } }],
  })!;
  assert.deepEqual([bare!.context, bare!.output], [200_000, 32_000]);
  assert.equal(capped!.output, 131_072);
});

test("a body that is no listing is unreadable rather than empty", () => {
  assert.equal(readOpenDesignCatalogue({ error: "nope" }), null);
  assert.deepEqual(readOpenDesignCatalogue({ data: [] }), []);
});
