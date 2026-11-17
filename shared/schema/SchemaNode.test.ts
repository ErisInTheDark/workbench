/*
 * No production exports. Protect schema nodes built by one module generation working inside another's schemas.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { schemaBuilders } from "./SchemaNode.ts";

test("nodes from another SchemaNode generation are recognised as nodes, not wrapped as real zod", async () => {
  const source = pathToFileURL(path.resolve(import.meta.dirname, "SchemaNode.ts")).href;
  const other = await import(`${source}?generation=other`) as typeof import("./SchemaNode.ts");
  const retained = schemaBuilders.string().optional();

  assert.ok(other.isSchemaNode(retained));
  const schema = other.schemaBuilders.object({ value: retained, name: other.schemaBuilders.string() });
  const json = schema.toJSONSchema() as { required?: string[] };
  assert.deepEqual(json.required, ["name"]);
});
