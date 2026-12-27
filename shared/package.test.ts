/* No production exports. Tests protect the zod this package pins, as patched by patches/zod@4.3.6.patch: schemas build their methods on first use, unchanged in behaviour. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

test("fresh zod schemas carry no per-instance method closures until one is used", () => {
  const schemas = [z.string().min(1), z.object({ id: z.uuid(), count: z.number().int() }).strict(), z.array(z.boolean()).optional()];
  for (const schema of schemas) {
    for (const method of ["parse", "safeParse", "optional", "refine", "describe", "toJSONSchema"]) {
      assert.equal(Object.hasOwn(schema, method), false, `${schema.type}.${method} is an own property`);
    }
  }
});

test("lazily built zod methods stay bound to their schema when detached", () => {
  // dxlint-ignore es-unbound-method -- proves detached calls stay bound
  const { parse, safeParse } = z.string().min(2);
  assert.equal(parse("ab"), "ab");
  assert.equal(safeParse("a").success, false);
  assert.throws(() => parse("a"), z.ZodError);
});

test("zod chains, metadata and standard schema behave as before", async () => {
  const schema = z.object({ name: z.string().trim(), tags: z.array(z.string()).default([]) }).strict().describe("a thing");
  assert.equal(schema.description, "a thing");
  assert.deepEqual(schema.parse({ name: " lily " }), { name: "lily", tags: [] });
  assert.equal(schema.safeParse({ name: "x", extra: 1 }).success, false);
  assert.equal(schema.optional().nullable().parse(null), null);
  assert.equal(z.string().meta({ title: "titled" }).meta()?.title, "titled");
  assert.deepEqual(Object.keys(schema.toJSONSchema().properties ?? {}), ["name", "tags"]);

  const standard = schema["~standard"];
  assert.deepEqual(await standard.validate({ name: "y" }), { value: { name: "y", tags: [] } });
  assert.equal(standard.jsonSchema.input({ target: "draft-2020-12" }).type, "object");
});
