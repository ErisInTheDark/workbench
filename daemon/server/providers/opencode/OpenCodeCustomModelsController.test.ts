/*
 * No production exports. Tests protect Workbench's OpenCode provider layer: edits land in SQLite and regenerate the native config
 * OpenCode hot-reloads, the editor's view merges the user's own config documents with that layer, user entries are overridden or
 * erased only through the layer, collisions and invalid edits are refused, and a blocked layer or failed file write is reported.
 */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable } from "workbench-shared/database/schema/schema-definition";
import {
  openCodeProviderEndpoints, openCodeProviderModels, openCodeProviders,
} from "../../lib/workbench/database/schema/opencode-provider-schema";
import OpenCodeCustomModelsController, { replaceOpenCodeConfigFile, type OpenCodeCustomModelsOptions } from "./OpenCodeCustomModelsController";

const LAYER = "/data/daemon/providers/opencode/workbench-opencode.json";
const USER = "/home/me/.config/opencode/opencode.json";

function setup(options: { documents?: object[]; providers?: { id: string; name: string }[]; layer?: OpenCodeCustomModelsOptions["layer"] } = {}) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  const tables = Object.fromEntries([openCodeProviders, openCodeProviderEndpoints, openCodeProviderModels].map(table => [table.name, table] as const));
  for (const table of Object.values(tables)) database.exec(renderCreateTable(table));
  const written: string[] = [];
  let failWrite = false;
  /** What OpenCode would read; null when the file is missing. */
  let onDisk: string | null = null;
  const create = () => new OpenCodeCustomModelsController({
    database: {
      query: async <Row extends WorkbenchDatabaseRow>(query: Parameters<OpenCodeCustomModelsOptions["database"]["query"]>[0]) => {
        const compiled = compileWorkbenchDatabaseStatement(tables, query);
        return database.prepare(compiled.sql).all(...compiled.parameters) as Row[];
      },
      executeTransaction: async statements => database.transaction(() => {
        let changes = 0;
        for (const statement of statements) {
          const compiled = compileWorkbenchDatabaseStatement(tables, statement);
          changes += database.prepare(compiled.sql).run(...compiled.parameters).changes;
        }
        return { changes };
      })(),
    },
    layer: options.layer ?? (() => ({ file: LAYER })),
    client: async () => ({
      config: { get: async () => [...options.documents ?? [], { type: "document", path: LAYER, info: { providers: { stale: {} } } }] },
      provider: { list: async () => ({ data: options.providers ?? [] }) },
    }) as never,
    writeFile: async (file, text) => {
      assert.equal(file, LAYER);
      if (failWrite) throw new Error("disk full");
      written.push(text);
      onDisk = text;
    },
    readFile: async file => {
      assert.equal(file, LAYER);
      return onDisk;
    },
    now: () => 1,
  });
  return {
    controller: create(),
    /** A fresh controller over the same tables, as after a daemon restart. */
    restart: create,
    layer: () => JSON.parse(written.at(-1) ?? "{}") as { providers?: Record<string, unknown>; policies?: unknown[] },
    failWrites: (value: boolean) => { failWrite = value; },
    /** Changes the file behind Workbench's back, as a hand edit, a deletion or a lost write would. */
    tamper: (text: string | null) => { onDisk = text; },
    onDisk: () => onDisk,
  };
}

const userDocument = {
  type: "document", path: USER,
  info: {
    providers: {
      "umans-ai-coding-plan": { models: { "mimo-lab": { name: "MiMo" }, "old-lab": {} } },
      "old-proxy": { name: "Old proxy", package: "@opencode/ai/providers/anthropic-compatible", settings: { baseURL: "http://localhost:4000" } },
    },
  },
};

test("adding models to an existing provider writes OpenCode's native provider config", async () => {
  const { controller, layer } = setup({ providers: [{ id: "umans-ai-coding-plan", name: "Umans" }] });
  await controller.update([
    { kind: "setModel", providerId: "umans-ai-coding-plan", modelId: "umans-mimo-v2.6-pro-lab", name: "MiMo V2.6 Pro" },
    { kind: "setModel", providerId: "umans-ai-coding-plan", modelId: "bare-lab", name: null },
  ]);
  assert.deepEqual(layer().providers, {
    "umans-ai-coding-plan": { models: { "umans-mimo-v2.6-pro-lab": { name: "MiMo V2.6 Pro" }, "bare-lab": {} } },
  });
  const [provider] = (await controller.read()).providers;
  assert.equal(provider?.name, "Umans");
  assert.deepEqual(provider?.models.map(model => [model.id, model.name, model.workbench]), [
    ["bare-lab", null, true], ["umans-mimo-v2.6-pro-lab", "MiMo V2.6 Pro", true],
  ]);
});

test("registers a whole new provider by API style and base URL, and refuses ids OpenCode already has", async () => {
  const { controller, layer } = setup({ providers: [{ id: "openai", name: "OpenAI" }] });
  await controller.update([
    { kind: "setProvider", providerId: "my-lab", custom: true, name: "My lab", endpoint: { apiStyle: "openai-responses", baseUrl: "https://lab.example.com/v1" } },
    { kind: "setModel", providerId: "my-lab", modelId: "lab-1", name: null },
  ]);
  assert.deepEqual(layer().providers?.["my-lab"], {
    name: "My lab", package: "@opencode/ai/providers/openai-compatible-responses", settings: { baseURL: "https://lab.example.com/v1" },
    models: { "lab-1": {} },
  });
  await assert.rejects(controller.update([
    { kind: "setProvider", providerId: "openai", custom: true, name: null, endpoint: { apiStyle: "openai-chat", baseUrl: "https://x.example/v1" } },
  ]), /already exists/u);
  await assert.rejects(controller.update([{ kind: "setProvider", providerId: "no-endpoint", custom: true, name: null, endpoint: null }]), /base URL/u);
});

test("merges the user's config with Workbench's layer, overriding and erasing only through the layer", async () => {
  const { controller, layer } = setup({ documents: [userDocument] });
  const before = await controller.read();
  assert.deepEqual(before.providers.map(entry => [entry.id, entry.sources, entry.workbench]), [
    ["old-proxy", [USER], false], ["umans-ai-coding-plan", [USER], false],
  ]);
  assert.deepEqual(before.providers[0]?.endpoint, {
    apiStyle: "anthropic", package: "@opencode/ai/providers/anthropic-compatible", baseUrl: "http://localhost:4000",
  });
  assert.equal(before.providers.some(entry => entry.id === "stale"), false);

  const after = await controller.update([
    { kind: "setModel", providerId: "umans-ai-coding-plan", modelId: "mimo-lab", name: "MiMo renamed" },
    { kind: "eraseModel", providerId: "umans-ai-coding-plan", modelId: "old-lab" },
    { kind: "eraseProvider", providerId: "old-proxy" },
  ]);
  assert.deepEqual(layer(), {
    $schema: "https://opencode.ai/config.json",
    providers: { "umans-ai-coding-plan": { models: { "mimo-lab": { name: "MiMo renamed" }, "old-lab": { disabled: true } } } },
    policies: [{ action: "provider.use", resource: "old-proxy", effect: "deny" }],
  });
  const umans = after.providers.find(entry => entry.id === "umans-ai-coding-plan");
  assert.deepEqual(umans?.models.map(model => [model.id, model.name, model.sources, model.workbench, model.erased]), [
    ["mimo-lab", "MiMo renamed", [USER], true, false], ["old-lab", null, [USER], true, true],
  ]);
  assert.equal(after.providers.find(entry => entry.id === "old-proxy")?.erased, true);

  const restored = await controller.update([
    { kind: "resetModel", providerId: "umans-ai-coding-plan", modelId: "mimo-lab" },
    { kind: "resetModel", providerId: "umans-ai-coding-plan", modelId: "old-lab" },
    { kind: "resetProvider", providerId: "old-proxy" },
  ]);
  assert.deepEqual(layer(), { $schema: "https://opencode.ai/config.json", providers: {}, policies: [] });
  assert.equal(restored.providers.every(entry => !entry.workbench && !entry.erased), true);
  assert.equal(restored.providers.find(entry => entry.id === "umans-ai-coding-plan")?.models.find(model => model.id === "mimo-lab")?.name, "MiMo");
});

test("the layer survives restarts and is regenerated from SQLite on publish", async () => {
  const first = setup({ providers: [{ id: "anthropic", name: "Anthropic" }] });
  await first.controller.update([{ kind: "setModel", providerId: "anthropic", modelId: "claude-lab", name: "Lab" }]);
  await first.restart().publish();
  assert.deepEqual(first.layer().providers, { anthropic: { models: { "claude-lab": { name: "Lab" } } } });
});

test("a failed config write keeps the saved edit and reports that OpenCode has not seen it", async () => {
  const { controller, failWrites } = setup({ providers: [{ id: "anthropic", name: "Anthropic" }] });
  failWrites(true);
  const saved = await controller.update([{ kind: "setModel", providerId: "anthropic", modelId: "claude-lab", name: null }]);
  assert.match(saved.pending ?? "", /disk full/u);
  assert.equal(saved.providers[0]?.models[0]?.id, "claude-lab");
  failWrites(false);
  assert.equal((await controller.publish(), await controller.read()).pending, null);
});

test("reading repairs an OpenCode file that drifted from SQLite or went missing", async () => {
  const { controller, tamper, onDisk } = setup({ providers: [{ id: "anthropic", name: "Anthropic" }] });
  await controller.update([{ kind: "setModel", providerId: "anthropic", modelId: "claude-lab", name: null }]);
  const expected = onDisk();
  tamper("{ \"providers\": {} }");
  assert.equal((await controller.read()).pending, null);
  assert.equal(onDisk(), expected);
  tamper(null);
  await controller.read();
  assert.equal(onDisk(), expected);
});

test("a failed repair stays reported until a later read repairs it", async () => {
  const { controller, tamper, failWrites, onDisk } = setup({ providers: [{ id: "anthropic", name: "Anthropic" }] });
  await controller.update([{ kind: "setModel", providerId: "anthropic", modelId: "claude-lab", name: null }]);
  const expected = onDisk();
  tamper(null);
  failWrites(true);
  assert.match((await controller.read()).pending ?? "", /disk full/u);
  failWrites(false);
  assert.equal((await controller.read()).pending, null);
  assert.equal(onDisk(), expected);
});

test("a rename blocked by a transient lock retries, then writes the file in place", async () => {
  const calls: string[] = [];
  let renames = 0;
  await replaceOpenCodeConfigFile("/layer/config.json", "{}", {
    mkdir: async () => undefined,
    writeFile: async file => { calls.push(`write ${file}`); },
    rename: async () => {
      renames++;
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    },
    rm: async file => { calls.push(`rm ${file}`); },
    wait: async () => undefined,
  });
  assert.ok(renames > 1);
  assert.equal(calls.at(-1), "write /layer/config.json");
  assert.ok(calls.some(call => call.startsWith("rm ") && call.endsWith(".tmp")));
});

test("a user-chosen OPENCODE_CONFIG blocks edits instead of replacing it", async () => {
  const { controller } = setup({ layer: () => ({ blocked: "OpenCode already loads OPENCODE_CONFIG=/home/me/team.json." }) });
  assert.match((await controller.read()).blocked ?? "", /team\.json/u);
  await assert.rejects(controller.update([{ kind: "setModel", providerId: "anthropic", modelId: "x", name: null }]), /team\.json/u);
});
