/*
 * No production exports. Tests that compiled schemas accept, build and reject exactly what real zod does.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { z } from "./index.ts";
import { toZod } from "./schema-zod.ts";
import type SchemaNode from "./SchemaNode.ts";

/** Same success, same output (key order included), same issues on failure. */
function agrees(schema: unknown, inputs: readonly unknown[]) {
  const node = schema as SchemaNode;
  for (const input of inputs) {
    const compiled = node.safeParse(structuredClone(input));
    const real = toZod(node).safeParse(structuredClone(input));
    const label = JSON.stringify(input);
    assert.equal(compiled.success, real.success, `success for ${label}`);
    if (compiled.success && real.success) {
      assert.deepEqual(compiled.data, real.data, `output for ${label}`);
      assert.equal(JSON.stringify(compiled.data), JSON.stringify(real.data), `key order for ${label}`);
    } else if (!compiled.success && !real.success) {
      assert.deepEqual(compiled.error.issues, real.error.issues, `issues for ${label}`);
    }
  }
}

test("objects strip, refuse or keep unknown keys in shape order, and keep only present optional keys", () => {
  const shape = { b: z.string(), a: z.number().optional(), c: z.unknown() };
  const inputs = [{ a: 1, b: "x", extra: true }, { b: "x" }, { b: "x", a: undefined }, { b: 1 }, null, [], { extra: 1, b: "y", c: null }];
  agrees(z.object(shape), inputs);
  agrees(z.object(shape).strict(), inputs);
  agrees(z.object(shape).loose(), inputs);
  agrees(z.object(shape).catchall(z.boolean()), inputs);
  agrees(z.object(shape).extend({ d: z.literal("d").default("d") }).pick({ b: true, d: true }), inputs);
  agrees(z.object(shape).partial().omit({ c: true }), [...inputs, {}]);
});

test("defaults are fresh per parse and catch values replace only failures", () => {
  const schema = z.object({ tags: z.array(z.string()).default([]), mode: z.enum(["a", "b"]).catch("a"), late: z.string().catch(() => "fallback") });
  const first = schema.parse({});
  first.tags.push("mutated");
  assert.deepEqual(schema.parse({}).tags, []);
  agrees(schema, [{}, { mode: "c", late: 4 }, { tags: ["x"], mode: "b", late: "kept" }, { tags: "nope" }]);
  agrees(z.string().prefault("seed").pipe(z.string().min(2)), [undefined, "", "ok"]);
  agrees(z.string().optional().nonoptional(), [undefined, "x"]);
  // An optional around a default still applies it; an absent optional-out key that fails is dropped, not an error.
  agrees(z.object({
    waiting: z.array(z.string()).default([]).optional(),
    flagged: z.string().optional().refine(value => value !== undefined),
    targets: z.array(z.string()).optional().overwrite(value => value ?? []),
    named: z.string().nullable().overwrite(value => value ?? "none"),
  }), [{}, { waiting: ["a"], flagged: "x", targets: ["t"], named: null }, { flagged: undefined, named: "n" }]);
});

test("string and number checks run in call order with zod's bounds", () => {
  agrees(z.string().trim().min(2).max(5).toLowerCase(), ["  Ab ", " a ", "abcdef", 3]);
  agrees(z.string().regex(/^a+$/gu).startsWith("a").endsWith("a"), ["aaa", "aab", "aaa"]);
  agrees(z.number().int().positive(), [1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"]);
  agrees(z.number().nonnegative().max(10).multipleOf(2), [0, 4, 5, 12, -2]);
  agrees(z.uuid(), ["123e4567-e89b-42d3-a456-426614174000", "nope"]);
  agrees(z.url(), ["https://example.com", "nope"]);
  agrees(z.iso.datetime(), ["2026-11-17T10:00:00.000Z", "yesterday"]);
  // dxlint-ignore-start es-no-deprecated -- the string forms still ship on schema nodes
  for (const format of [z.string().uuid(), z.string().url(), z.string().email(), z.string().datetime()]) {
    assert.equal(format.safeParse("nope").success, false);
  }
  // dxlint-ignore-end
});

test("unions pick the first match and discriminated unions route by their discriminator", () => {
  agrees(z.union([z.string().transform(value => value.length), z.string()]), ["abc", 1]);
  const circle = z.object({ kind: z.literal("circle"), radius: z.number() }).strict();
  const box = z.object({ kind: z.enum(["box", "square"]), side: z.number() });
  const shape = z.discriminatedUnion("kind", [circle, box]);
  agrees(shape, [{ kind: "circle", radius: 1 }, { kind: "square", side: 2, extra: 1 }, { kind: "circle", side: 2 }, { kind: "line" }, "circle"]);
  const nested = z.discriminatedUnion("kind", [shape, z.object({ kind: z.literal("line"), length: z.number() })]);
  agrees(nested, [{ kind: "line", length: 3 }, { kind: "box", side: 1 }, { kind: "dot" }]);
});

test("records check keys, require every enum key unless partial, and lazy schemas recurse", () => {
  agrees(z.record(z.string().min(2), z.number()), [{ ab: 1 }, { a: 1 }, { ab: "x" }, []]);
  agrees(z.record(z.enum(["x", "y"]), z.boolean()), [{ x: true, y: false }, { x: true }, { x: true, y: true, z: true }]);
  agrees(z.partialRecord(z.enum(["x", "y"]), z.boolean()), [{ x: true }, {}, { z: true }]);
  type Tree = { name: string; children: Tree[] };
  const tree: z.ZodType<Tree> = z.lazy(() => z.object({ name: z.string(), children: z.array(tree) }));
  agrees(tree, [{ name: "a", children: [{ name: "b", children: [] }] }, { name: "a", children: [{ name: 1, children: [] }] }]);
});

test("refinements, transforms and preprocessing decide like zod and fail with zod's issues", () => {
  agrees(z.string().refine(value => value !== "no", { message: "not no" }), ["yes", "no"]);
  agrees(z.number().superRefine((value, context) => {
    if (value > 3) context.addIssue({ code: "custom", message: "too big" });
  }), [1, 5]);
  agrees(z.preprocess(value => typeof value === "string" ? value.trim() : value, z.string().min(1)), [" a ", "  ", 2]);
  agrees(z.object({ at: z.string().transform(value => value.toUpperCase()) }).readonly(), [{ at: "x" }, { at: 1 }]);
  assert.ok(Object.isFrozen(z.array(z.string()).readonly().parse(["a"])));
});

test("parse methods work detached and throw zod's error", () => {
  // dxlint-ignore es-unbound-method -- proves detached calls stay bound
  const { parse, safeParse } = z.string().min(2);
  assert.equal(parse("ab"), "ab");
  assert.equal(safeParse("a").success, false);
  assert.throws(() => parse("a"), z.ZodError);
});
