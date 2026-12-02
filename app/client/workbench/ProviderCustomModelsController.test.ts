/*
 * No production exports. Tests protect configuration writes from asynchronous OpenCode catalogue updates.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderCustomModelsSnapshot } from "workbench-shared/workbench/provider/provider-custom-models";
import ProviderCustomModelsController, { type ProviderCatalogueModel } from "./ProviderCustomModelsController";

const configured: ProviderCustomModelsSnapshot = { provider: "opencode", blocked: null, pending: null, providers: [] };
const model = (tokens: number): ProviderCatalogueModel => ({
  id: "lab/model", displayName: "Model", hidden: false, maxContextWindowTokens: tokens,
});

test("the settings publish a successful save independently of a stale catalogue reply", async () => {
  const stale = Promise.withResolvers<ProviderCatalogueModel[]>();
  const started = Promise.withResolvers<void>();
  const controller = new ProviderCustomModelsController({
    read: async () => configured,
    update: async () => configured,
    catalogue: async (_provider, forceRefresh) => {
      if (!forceRefresh) return [model(1_000_000)];
      started.resolve();
      return stale.promise;
    },
  }, "opencode");
  const saved = controller.apply([{ kind: "setModelContextWindow", providerId: "lab", modelId: "model", tokens: 1_000_000 }]);
  await started.promise;
  try {
    assert.equal(controller.getSnapshot().snapshot, configured);
    await controller.refreshCatalogue();
  } finally {
    stale.resolve([model(200_000)]);
  }
  assert.equal(await saved, true);
  assert.equal(controller.getSnapshot().catalogue[0]?.maxContextWindowTokens, 1_000_000);
});

test("a catalogue failure does not report a failed settings save", async () => {
  const controller = new ProviderCustomModelsController({
    read: async () => configured,
    update: async () => configured,
    catalogue: async () => { throw new Error("Catalogue unavailable"); },
  }, "opencode");
  assert.equal(await controller.apply([{ kind: "setModelContextWindow", providerId: "lab", modelId: "model", tokens: null }]), true);
  assert.equal(controller.getSnapshot().snapshot, configured);
  assert.equal(controller.getSnapshot().error, "");
  assert.match(controller.getSnapshot().catalogueError, /Catalogue unavailable/u);
});
