/*
 * No production exports. Tests that workbench's own schemas build entirely as compiled nodes.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { schemaFallbacks } from "./SchemaNode.ts";
import { schemaMaterialisations } from "./schema-zod.ts";

test("loading the daemon's core graph builds every schema as a node, borrowing nothing from real zod", async () => {
  const coreNode = path.resolve(import.meta.dirname, "../../daemon/server/core/WorkbenchCoreNode.ts");
  await import(pathToFileURL(coreNode).href);
  assert.deepEqual(Object.fromEntries(schemaFallbacks()), {});
  assert.equal(schemaMaterialisations(), 0);
});
