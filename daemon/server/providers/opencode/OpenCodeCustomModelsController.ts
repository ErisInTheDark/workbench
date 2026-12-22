/*
 * Exports:
 * - OpenCodeCustomModelsOptions: storage, layer location, live service and file boundaries.
 * - ConfigFileSystem/replaceOpenCodeConfigFile: replace the generated file whole, retrying renames a transient lock refuses and
 *   writing in place when the lock outlasts them.
 * - default OpenCodeCustomModelsController: own Workbench's OpenCode provider layer: SQLite holds the truth, every change regenerates
 *   the native config file OpenCode loads through OPENCODE_CONFIG and reloads a live service, every read repairs that file when it
 *   drifted, and reads merge the user's own config documents with that layer for the editor.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { z } from "workbench-shared/schema";
import { deleteRows, insertRow, selectRows } from "workbench-shared/database/workbench-database-statements";
import type WorkbenchDatabaseController from "../../database/WorkbenchDatabaseController";
import type {
  CustomModelProvider, CustomModelRow, ProviderApiStyle, ProviderCustomModelEdit, ProviderCustomModelsSnapshot,
} from "workbench-shared/workbench/provider/provider-custom-models";
import {
  openCodeProviderEndpoints, openCodeProviderModels, openCodeProviders,
} from "../../lib/workbench/database/schema/opencode-provider-schema";
import type { WorkbenchOpenCodeClient } from "./OpenCodeServiceController";

export interface OpenCodeCustomModelsOptions {
  database: Pick<WorkbenchDatabaseController, "query" | "executeTransaction">;
  /** Where the generated layer goes, or why Workbench can't add one. */
  layer: () => { file: string } | { blocked: string };
  client: () => Promise<Pick<WorkbenchOpenCodeClient, "config" | "provider">>;
  /** Makes a running service reread the written file; a no-op when none runs, since a starting service reads it anyway. */
  reload: () => Promise<void>;
  /** Replaces the file whole, so OpenCode never reads half of it. */
  writeFile?: (file: string, text: string) => Promise<void>;
  /** The file as OpenCode would read it now; null when missing. */
  readFile?: (file: string) => Promise<string | null>;
  now?: () => number;
}

const packages: Record<ProviderApiStyle, string> = {
  "openai-chat": "@opencode/ai/providers/openai-compatible",
  "openai-responses": "@opencode/ai/providers/openai-compatible-responses",
  anthropic: "@opencode/ai/providers/anthropic-compatible",
};
const styleOf = (pkg: string) => (Object.keys(packages) as ProviderApiStyle[]).find(style => packages[style] === pkg) ?? null;

type LayerModel = { state: "set" | "erased"; name: string | null; contextWindowTokens: number | null };
type LayerProvider = {
  kind: "extend" | "custom" | "erased";
  name: string | null;
  createdAt: number;
  endpoint: { apiStyle: ProviderApiStyle; baseUrl: string } | null;
  models: Map<string, LayerModel>;
};
type Layer = Map<string, LayerProvider>;

/** The parts of a user's provider config the editor shows; everything else stays OpenCode's to interpret. */
const UserProviderSchema = z.object({
  name: z.string().optional(),
  package: z.string().optional(),
  settings: z.object({ baseURL: z.string().optional() }).loose().optional(),
  models: z.record(z.string(), z.object({ name: z.string().optional() }).loose()).optional(),
}).loose();
type UserProvider = { sources: string[]; name: string | null; package: string | null; baseUrl: string | null; models: Map<string, { name: string | null; sources: string[] }> };

export interface ConfigFileSystem {
  mkdir(directory: string): Promise<unknown>;
  writeFile(file: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(file: string): Promise<void>;
  wait(ms: number): Promise<void>;
}

const nodeFiles: ConfigFileSystem = {
  mkdir: directory => mkdir(directory, { recursive: true }),
  writeFile: (file, text) => writeFile(file, text),
  rename,
  rm: file => rm(file, { force: true }),
  wait: ms => delay(ms),
};

/** Windows refuses a rename while a watcher or scanner briefly holds the target; these clear on their own. */
const TRANSIENT_LOCKS = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_WAITS_MS = [50, 150, 400];

/** Replaces the file whole so OpenCode never reads half of it. A rename still locked after the retries writes the file in place. */
export async function replaceOpenCodeConfigFile(file: string, text: string, files: ConfigFileSystem = nodeFiles) {
  await files.mkdir(path.dirname(file));
  const temporary = `${file}.${process.pid}.tmp`;
  await files.writeFile(temporary, text);
  for (const wait of [...RENAME_WAITS_MS, null]) {
    try {
      await files.rename(temporary, file);
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : null;
      if (typeof code !== "string" || !TRANSIENT_LOCKS.has(code)) {
        await files.rm(temporary);
        throw error;
      }
      if (wait !== null) await files.wait(wait);
    }
  }
  await files.rm(temporary);
  await files.writeFile(file, text);
}

async function readConfigFile(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** OpenCode's native config for the layer: provider entries, and deny policies for erased providers. */
function render(layer: Layer) {
  const providers: Record<string, object> = {};
  const policies: object[] = [];
  for (const [id, provider] of [...layer].sort(([left], [right]) => left.localeCompare(right))) {
    if (provider.kind === "erased") {
      policies.push({ action: "provider.use", resource: id, effect: "deny" });
      continue;
    }
    const models = Object.fromEntries([...provider.models].map(([modelId, model]) =>
      [modelId, model.state === "erased" ? { disabled: true } : {
        ...model.name ? { name: model.name } : {},
        ...model.contextWindowTokens === null ? {} : { limit: { context: model.contextWindowTokens } },
      }]));
    providers[id] = {
      ...provider.name ? { name: provider.name } : {},
      ...provider.endpoint ? { package: packages[provider.endpoint.apiStyle], settings: { baseURL: provider.endpoint.baseUrl } } : {},
      ...provider.models.size ? { models } : {},
    };
  }
  return `${JSON.stringify({ $schema: "https://opencode.ai/config.json", providers, policies }, null, 2)}\n`;
}

/** An extended provider with nothing left to add or override leaves the layer. */
function prune(layer: Layer, id: string) {
  const provider = layer.get(id);
  if (provider?.kind === "extend" && !provider.name && !provider.endpoint && !provider.models.size) layer.delete(id);
}

export default class OpenCodeCustomModelsController {
  /** Why the last save didn't reach OpenCode; cleared by the next successful write. */
  private pending: string | null = null;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: OpenCodeCustomModelsOptions) {}

  /** Also repairs OpenCode's file when it no longer matches SQLite, so opening the editor heals any drift. */
  async read(): Promise<ProviderCustomModelsSnapshot> {
    const location = this.options.layer();
    if ("file" in location) await this.reconcile(location.file);
    const [layer, live] = await Promise.all([this.load(), this.readLive("file" in location ? location.file : null)]);
    return {
      provider: "opencode",
      blocked: "blocked" in location ? location.blocked : null,
      pending: this.pending,
      providers: this.merge(layer, live.user, live.choices),
    };
  }

  /** Applies every edit in one transaction, then regenerates OpenCode's file. */
  async update(edits: readonly ProviderCustomModelEdit[]) {
    const location = this.options.layer();
    if ("blocked" in location) throw new Error(location.blocked);
    const run = this.writing.then(async () => {
      const layer = await this.load();
      const before = [...layer.keys()];
      const live = await this.readLive(location.file);
      for (const edit of edits) this.apply(layer, edit, live);
      // The layer is a handful of rows, so it is rewritten whole rather than diffed.
      await this.options.database.executeTransaction([
        ...before.flatMap(id => [
          deleteRows(openCodeProviderModels, { provider_id: id }), deleteRows(openCodeProviderEndpoints, { provider_id: id }),
          deleteRows(openCodeProviders, { provider_id: id }),
        ]),
        ...[...layer].flatMap(([id, provider]) => [
          insertRow(openCodeProviders, { provider_id: id, kind: provider.kind, name: provider.name, created_at: provider.createdAt }),
          ...provider.endpoint
            ? [insertRow(openCodeProviderEndpoints, { provider_id: id, api_style: provider.endpoint.apiStyle, base_url: provider.endpoint.baseUrl })] : [],
          ...[...provider.models].map(([modelId, model]) =>
            insertRow(openCodeProviderModels, {
              provider_id: id, model_id: modelId, state: model.state, name: model.name, context_window_tokens: model.contextWindowTokens,
            })),
        ]),
      ]);
      await this.write(location.file, layer);
    });
    this.writing = run.catch(() => undefined);
    await run;
    return await this.read();
  }

  /** Regenerates OpenCode's file from SQLite when it differs, such as when the daemon starts. */
  async publish() {
    const location = this.options.layer();
    if ("file" in location) await this.reconcile(location.file);
  }

  private async reconcile(file: string) {
    const run = this.writing.then(async () => {
      const layer = await this.load();
      let current: string | null;
      try {
        current = await (this.options.readFile ?? readConfigFile)(file);
      } catch {
        current = null;
      }
      if (current !== render(layer)) await this.write(file, layer);
    });
    this.writing = run.catch(() => undefined);
    await run;
  }

  private async write(file: string, layer: Layer) {
    const reason = (error: unknown) => (error instanceof Error ? error.message : "unknown failure").slice(0, 300);
    try {
      await (this.options.writeFile ?? replaceOpenCodeConfigFile)(file, render(layer));
    } catch (error) {
      this.pending = `Saved, but OpenCode's config couldn't be updated: ${reason(error)}`;
      return;
    }
    try {
      await this.options.reload();
      this.pending = null;
    } catch (error) {
      this.pending = `Saved, but OpenCode couldn't reload its config: ${reason(error)}`;
    }
  }

  private apply(layer: Layer, edit: ProviderCustomModelEdit, live: { user: Map<string, UserProvider>; choices: { id: string }[] }) {
    const id = edit.providerId;
    const existing = layer.get(id);
    const provider = () => {
      if (existing?.kind === "erased") throw new Error(`Restore ${id} before changing it.`);
      if (existing) return existing;
      const created: LayerProvider = { kind: "extend", name: null, createdAt: (this.options.now ?? Date.now)(), endpoint: null, models: new Map() };
      layer.set(id, created);
      return created;
    };
    switch (edit.kind) {
      case "setModel": {
        const models = provider().models;
        models.set(edit.modelId, {
          state: "set", name: edit.name || null, contextWindowTokens: models.get(edit.modelId)?.contextWindowTokens ?? null,
        });
        return;
      }
      case "setModelContextWindow": {
        const model = existing?.models.get(edit.modelId);
        const defined = live.user.get(id)?.models.has(edit.modelId);
        if (existing?.kind === "erased") throw new Error(`Restore ${id} before changing it.`);
        if (model?.state === "erased") throw new Error(`Restore ${edit.modelId} before changing it.`);
        if (!model && !defined) throw new Error(`${edit.modelId} is no longer configured.`);
        if (edit.tokens === null && defined && !model?.name) {
          existing?.models.delete(edit.modelId);
          prune(layer, id);
        } else {
          provider().models.set(edit.modelId, { state: "set", name: model?.name ?? null, contextWindowTokens: edit.tokens });
        }
        return;
      }
      case "eraseModel": provider().models.set(edit.modelId, { state: "erased", name: null, contextWindowTokens: null }); return;
      case "resetModel": existing?.models.delete(edit.modelId); prune(layer, id); return;
      case "setProvider": {
        const custom = edit.custom || existing?.kind === "custom";
        if (custom && !edit.endpoint) throw new Error("A new provider needs an API style and base URL.");
        if (custom && existing?.kind !== "custom" && (live.user.has(id) || live.choices.some(choice => choice.id === id))) {
          throw new Error(`A provider called ${id} already exists.`);
        }
        const target = provider();
        target.kind = custom ? "custom" : "extend";
        target.name = edit.name || null;
        target.endpoint = edit.endpoint;
        prune(layer, id);
        return;
      }
      case "eraseProvider":
        layer.set(id, { kind: "erased", name: null, createdAt: existing?.createdAt ?? (this.options.now ?? Date.now)(), endpoint: null, models: new Map() });
        return;
      case "resetProvider": layer.delete(id);
    }
  }

  private async load(): Promise<Layer> {
    const { query } = this.options.database;
    const [providers, endpoints, models] = await Promise.all([
      query(selectRows(openCodeProviders)), query(selectRows(openCodeProviderEndpoints)), query(selectRows(openCodeProviderModels)),
    ]);
    const layer: Layer = new Map(providers.map(row => [row.provider_id, {
      kind: row.kind, name: row.name, createdAt: row.created_at, endpoint: null, models: new Map(),
    }]));
    for (const row of endpoints) {
      const provider = layer.get(row.provider_id);
      if (provider) provider.endpoint = { apiStyle: row.api_style, baseUrl: row.base_url };
    }
    for (const row of models) layer.get(row.provider_id)?.models.set(row.model_id, {
      state: row.state, name: row.name, contextWindowTokens: row.context_window_tokens,
    });
    return layer;
  }

  /** The user's provider config from every config file OpenCode loads except Workbench's own, and providers models can join. */
  private async readLive(ownFile: string | null) {
    const client = await this.options.client();
    const [documents, available] = await Promise.all([client.config.get(), client.provider.list()]);
    const own = ownFile ? path.resolve(ownFile) : null;
    const user = new Map<string, UserProvider>();
    for (const document of documents) {
      if (document.type !== "document" || !document.path || path.resolve(document.path) === own) continue;
      for (const [id, raw] of Object.entries(document.info.providers ?? {})) {
        const parsed = UserProviderSchema.safeParse(raw);
        if (!parsed.success) continue;
        const entry: UserProvider = user.get(id) ?? { sources: [], name: null, package: null, baseUrl: null, models: new Map() };
        entry.sources.push(document.path);
        entry.name = parsed.data.name ?? entry.name;
        entry.package = parsed.data.package ?? entry.package;
        entry.baseUrl = parsed.data.settings?.baseURL ?? entry.baseUrl;
        for (const [modelId, model] of Object.entries(parsed.data.models ?? {})) {
          const current = entry.models.get(modelId) ?? { name: null, sources: [] };
          entry.models.set(modelId, { name: model.name ?? current.name, sources: [...current.sources, document.path] });
        }
        user.set(id, entry);
      }
    }
    return { user, choices: available.data.map(provider => ({ id: provider.id, name: provider.name })) };
  }

  private merge(layer: Layer, user: Map<string, UserProvider>, choices: readonly { id: string; name: string }[]): CustomModelProvider[] {
    const ids = [...new Set([...user.keys(), ...layer.keys()])].sort();
    return ids.map(id => {
      const own = layer.get(id);
      const theirs = user.get(id);
      const endpoint = own?.endpoint
        ? { apiStyle: own.endpoint.apiStyle, package: packages[own.endpoint.apiStyle], baseUrl: own.endpoint.baseUrl }
        : theirs?.package ? { apiStyle: styleOf(theirs.package), package: theirs.package, baseUrl: theirs.baseUrl } : null;
      const modelIds = [...new Set([...theirs?.models.keys() ?? [], ...own?.models.keys() ?? []])].sort();
      const models = modelIds.map((modelId): CustomModelRow => {
        const mine = own?.models.get(modelId);
        const defined = theirs?.models.get(modelId);
        return {
          id: modelId, name: mine?.name ?? defined?.name ?? null, sources: defined?.sources ?? [],
          contextWindowOverrideTokens: mine?.contextWindowTokens ?? null,
          workbench: Boolean(mine), erased: mine?.state === "erased",
        };
      });
      return {
        id, name: own?.name ?? theirs?.name ?? choices.find(choice => choice.id === id)?.name ?? null, endpoint,
        sources: theirs?.sources ?? [], custom: own?.kind === "custom", workbench: Boolean(own), erased: own?.kind === "erased", models,
      };
    });
  }
}
