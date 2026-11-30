/*
 * No production exports. Regression wards for OpenDesign Go's live model inventory: it is bound to the connection that listed
 * it, survives transient failures with one pending retry, and is cleared when amr-link rejects the key.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectionInfo } from "@opencode/client";
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import OpenDesignGoController from "./OpenDesignGoController";

const connection = { type: "credential", id: "cred_1" } as ConnectionInfo;
const credential = async () => ({ token: "sk-amr-key", type: "key" as const, metadata: {}, connection });
const LISTING = { data: [{ id: "deepseek-v4.1-flash", metadata: { context_limit: 1_048_000, context_budget: 232_000 } }] };

/** Records what a provider transform adds, the way OpenCode's editor would receive it. */
function render(controller: OpenDesignGoController) {
  const added: { sourceConnection?: ConnectionInfo; models: string[] }[] = [];
  const editor = {
    get: () => undefined,
    add: (input: { sourceConnection?: ConnectionInfo }) => { added.push({ sourceConnection: input.sourceConnection, models: [] }); },
    models: {
      update: (_provider: string, model: string, update: (entry: object) => void) => {
        update({ capabilities: {} });
        added.at(-1)!.models.push(model);
      },
    },
  } as unknown as ProviderEditor;
  controller.providers(editor);
  return added[0]!;
}

function setup(replies: (() => Response)[]) {
  const scheduled: (() => void)[] = [];
  let reloads = 0;
  const controller = new OpenDesignGoController({
    resolveCredential: credential,
    reloadProviders: async () => { reloads++; },
    fetch: async () => {
      const next = replies.shift();
      if (!next) throw new Error("listed past the script");
      return next();
    },
    schedule: run => { scheduled.push(run); return () => undefined; },
    warn: () => undefined,
  });
  return { controller, scheduled, reloads: () => reloads };
}

test("the listing is served bound to the connection that produced it", async () => {
  const { controller, reloads } = setup([() => Response.json(LISTING)]);
  assert.deepEqual(render(controller), { sourceConnection: undefined, models: [] });
  await controller.refresh();
  assert.deepEqual(render(controller), { sourceConnection: connection, models: ["deepseek-v4.1-flash"] });
  assert.equal(reloads(), 1);
});

test("a transient failure keeps the last listing and schedules one retry; a rejected key clears it", async () => {
  const { controller, scheduled } = setup([
    () => Response.json(LISTING),
    () => new Response("busy", { status: 503 }),
    () => new Response("{}", { status: 401 }),
  ]);
  await controller.refresh();
  await controller.refresh();
  assert.equal(scheduled.length, 1);
  assert.deepEqual(render(controller).models, ["deepseek-v4.1-flash"]);
  scheduled[0]!();
  await controller.refresh();
  assert.deepEqual(render(controller), { sourceConnection: undefined, models: [] });
  assert.equal(scheduled.length, 1);
});
