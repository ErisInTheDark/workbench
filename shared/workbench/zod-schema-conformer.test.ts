/*
 * Exports: none. Protect schema-guided repair, trusted defaults and fallback-free collection recovery.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { z } from "../schema/index.ts";

import { conformToZodSchema } from "./zod-schema-conformer.ts";

test("a preprocessed schema repairs inside its output shape instead of replacing the whole value", () => {
  const renamed = z.preprocess(
    value => value && typeof value === "object" && "legacyName" in value
      ? (({ legacyName, ...rest }) => ({ ...rest, name: legacyName }))(value as { legacyName: unknown })
      : value,
    z.object({ count: z.number().int(), name: z.string() }).strict(),
  );
  const conformed = conformToZodSchema(renamed, { count: "broken", legacyName: "kept" }, { count: 0, name: "fallback" });

  assert.deepEqual(conformed.data, { count: 0, name: "kept" });
  assert.deepEqual(conformed.repairedPaths, [["count"]]);
});

test("conformance preserves valid siblings and valid array entries", () => {
  const schema = z.object({
    nested: z.object({ count: z.number().int(), label: z.string() }).strict(),
    tags: z.array(z.string()),
    title: z.string(),
  }).strict();
  const conformed = conformToZodSchema(schema, {
    nested: { count: "old", label: "kept", stale: true },
    stale: true,
    tags: ["one", 2, "two"],
    title: "kept",
  }, {
    nested: { count: 0, label: "fallback" },
    tags: [],
    title: "fallback",
  });

  assert.deepEqual(conformed.data, {
    nested: { count: 0, label: "kept" },
    tags: ["one", "two"],
    title: "kept",
  });
  assert.deepEqual(conformed.repairedPaths, [
    ["nested", "count"],
    ["nested", "stale"],
    ["tags", 1],
    ["stale"],
  ]);
  assert.deepEqual(conformed.fallbackPaths, [["nested", "count"]]);
});

test("array entries beyond the default keep fallback-free repairs and drop only what cannot be repaired", () => {
  const schema = z.object({ rows: z.array(z.object({ id: z.string(), meta: z.object({ n: z.number() }).strict() }).strict()) }).strict();
  const conformed = conformToZodSchema(schema, {
    rows: [
      { id: "a", meta: { n: 1 }, added: true },
      { id: "b", meta: { n: 2, nestedAdded: true } },
      { id: 3, meta: { n: 3 } },
    ],
  }, { rows: [] });
  assert.deepEqual(conformed.data.rows, [{ id: "a", meta: { n: 1 } }, { id: "b", meta: { n: 2 } }]);
  assert.ok(conformed.repairedPaths.some((path) => path.join(".") === "rows.2"), "the unrepairable entry is reported as dropped");
  assert.deepEqual(conformed.fallbackPaths, []);
});

test("conformance selects a default union branch and still runs transforms", () => {
  const schema = z.discriminatedUnion("kind", [
    z.object({ count: z.number().int(), kind: z.literal("thread"), title: z.string() }).strict(),
    z.object({ kind: z.literal("draft"), prompt: z.string() }).strict(),
  ]).transform((value) => ({ ...value, conformed: true as const }));
  const conformed = conformToZodSchema(schema, {
    count: "old",
    kind: "thread",
    title: "kept",
  }, {
    count: 0,
    kind: "thread",
    title: "fallback",
  });

  assert.deepEqual(conformed.data, { conformed: true, count: 0, kind: "thread", title: "kept" });
  assert.deepEqual(conformed.repairedPaths, [["count"]]);
  assert.deepEqual(conformed.fallbackPaths, [["count"]]);
});

test("defaults never switch a repairable value to the default's union branch", () => {
  const schema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("custom"), model: z.string() }).strict(),
    z.object({ kind: z.literal("profile"), model: z.string(), profileId: z.string() }).strict(),
  ]);
  const conformed = conformToZodSchema(schema, {
    kind: "profile", model: "kept", profileId: "linked", retired: true,
  }, { kind: "custom", model: "fallback" });

  assert.deepEqual(conformed.data, { kind: "profile", model: "kept", profileId: "linked" });
  assert.deepEqual(conformed.repairedPaths, [["retired"]]);
  assert.deepEqual(conformed.fallbackPaths, []);
});

test("a cross-field failure falls back at its smallest schema node", () => {
  const rangeSchema = z.object({ high: z.number(), low: z.number() }).strict().superRefine((value, context) => {
    if (value.low <= value.high) return;
    context.addIssue({ code: "custom", message: "low must not exceed high" });
  });
  const schema = z.object({ range: rangeSchema, title: z.string() }).strict();
  const conformed = conformToZodSchema(schema, {
    range: { high: 2, low: 5 },
    title: "kept",
  }, {
    range: { high: 1, low: 0 },
    title: "fallback",
  });

  assert.deepEqual(conformed.data, { range: { high: 1, low: 0 }, title: "kept" });
  assert.deepEqual(conformed.repairedPaths, [["range"]]);
});

test("an invalid default is a programming error", () => {
  const schema = z.object({ count: z.number().int() }).strict();
  assert.throws(
    () => conformToZodSchema(schema, { count: "old" }, { count: "invalid" } as never),
    z.ZodError,
  );
});

test("fallback-free repair preserves nested siblings and reports discarded entries separately from extra keys", () => {
  const row = z.object({
    id: z.string(), note: z.string().optional(),
    children: z.array(z.object({ id: z.string() }).strict()),
  }).strict();
  const schema = z.object({ rows: z.array(row), byId: z.record(z.string(), row) }).strict();
  const result = conformToZodSchema(schema, {
    rows: [
      { id: "kept", note: 7, children: [{ id: "child", future: true }, { id: 2 }], future: true },
      { id: 3, children: [] },
    ],
    byId: { kept: { id: "record", children: [], future: true }, bad: { id: false, children: [] } },
    future: true,
  });
  assert.equal(result.success, true);
  if (!result.success) return;
  assert.deepEqual(result.data, {
    rows: [{ id: "kept", children: [{ id: "child" }] }],
    byId: { kept: { id: "record", children: [] } },
  });
  assert.ok(result.discardedPaths.some(path => path.join(".") === "rows.0.note"));
  assert.ok(result.discardedPaths.some(path => path.join(".") === "rows.0.children.1"));
  assert.ok(result.discardedPaths.some(path => path.join(".") === "rows.1"));
  assert.ok(result.discardedPaths.some(path => path.join(".") === "byId.bad"));
  assert.ok(!result.discardedPaths.some(path => path.at(-1) === "future"));
  assert.ok(result.repairedPaths.some(path => path.join(".") === "rows.0.children.0.future"));
});

test("fallback-free unions follow the incoming discriminator and never invent required identity", () => {
  const schema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("first"), id: z.uuid(), rows: z.array(z.string()) }).strict(),
    z.object({ kind: z.literal("second"), title: z.string() }).strict(),
  ]).transform(value => ({ ...value, accepted: true }));
  const result = conformToZodSchema(schema, { kind: "second", title: "kept", future: true });
  assert.equal(result.success, true);
  if (result.success) {
    assert.deepEqual(result.data, { kind: "second", title: "kept", accepted: true });
    assert.deepEqual(result.discardedPaths, []);
  }
  assert.equal(conformToZodSchema(schema, { kind: "unknown", title: "kept" }).success, false);
  assert.equal(conformToZodSchema(schema, { kind: "first", rows: [] }).success, false);
});
