/*
 * Exports:
 * - realZod: the zod library itself, for what nodes defer to.
 * - toZod: the real zod schema a node stands for, built once on first need (failures, JSON schema, introspection, fallbacks).
 * - leafSchema: the real zod schema behind a check zod owns (formats, multipleOf), built once.
 * - schemaMaterialisations: how many nodes and checks needed real zod so far.
 */
import { z as realZod } from "zod";

import type SchemaNode from "./SchemaNode.ts";
import type { SchemaCheck } from "./SchemaNode.ts";

export { realZod };
type RealSchema = realZod.ZodType;

const built = new WeakMap<object, RealSchema>();
let materialisations = 0;

export function schemaMaterialisations() {
  return materialisations;
}

function remember<T extends object>(key: T, build: () => RealSchema) {
  let schema = built.get(key);
  if (!schema) {
    materialisations++;
    schema = build();
    built.set(key, schema);
  }
  return schema;
}

export function leafSchema(check: SchemaCheck) {
  return remember(check, () => (check.value as (zod: typeof realZod) => RealSchema)(realZod));
}

/** Untyped on purpose: each step re-applies the zod method the node recorded, whatever the schema's kind. */
type Chainable = RealSchema & Record<string, (...args: unknown[]) => RealSchema>;

function withChecks(schema: RealSchema, checks: readonly SchemaCheck[] = []): RealSchema {
  let current = schema as Chainable;
  for (const check of checks) {
    switch (check.kind) {
      case "lower": current = current.toLowerCase() as Chainable; break;
      case "upper": current = current.toUpperCase() as Chainable; break;
      case "zod": current = current.check(...(leafSchema(check)._zod.def.checks ?? []) as never[]) as Chainable; break;
      case "int": case "trim": current = current[check.kind]() as Chainable; break;
      default: current = current[check.kind](check.value as never, check.params as never) as Chainable;
    }
  }
  return current;
}

const shapeOf = (shape: Readonly<Record<string, SchemaNode>>) => Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, toZod(value)]));

function build(node: SchemaNode): RealSchema {
  switch (node.kind) {
    case "zod": return node.schema!;
    case "leaf": return withChecks(node.build!(realZod), node.checks);
    case "string": return withChecks(realZod.string(), node.checks);
    case "number": return withChecks(realZod.number(), node.checks);
    case "boolean": return realZod.boolean();
    case "null": return realZod.null();
    case "undefined": return realZod.undefined();
    case "unknown": return withChecks(realZod.unknown(), node.checks);
    case "any": return realZod.any();
    case "never": return realZod.never();
    case "literal": return withChecks(realZod.literal(node.values as never), node.checks);
    case "enum": return withChecks(realZod.enum(node.values as never), node.checks);
    case "array": return withChecks(realZod.array(toZod(node.element!)), node.checks);
    case "tuple": return withChecks(realZod.tuple(node.items!.map(toZod) as never), node.checks);
    case "object": {
      const schema = realZod.object(shapeOf(node.shape!));
      const moded = node.mode === "strict" ? schema.strict()
        : node.mode === "passthrough" ? schema.passthrough()
          : node.mode === "catchall" ? schema.catchall(toZod(node.catchallType!)) : schema;
      return withChecks(moded, node.checks);
    }
    case "union": return withChecks(realZod.union(node.options!.map(toZod) as never), node.checks);
    case "discriminatedUnion": return withChecks(realZod.discriminatedUnion(node.discriminator!, node.options!.map(toZod) as never), node.checks);
    case "record": {
      const key = toZod(node.keyType!) as never;
      return withChecks(node.optionalKeys ?realZod.partialRecord(key, toZod(node.valueType!)) : realZod.record(key, toZod(node.valueType!)), node.checks);
    }
    case "lazy": return realZod.lazy(() => toZod(node.resolveLazy()));
    case "optional": return withChecks(toZod(node.inner!).optional(), node.checks);
    case "nullable": return withChecks(toZod(node.inner!).nullable(), node.checks);
    case "nonoptional": return withChecks(toZod(node.inner!).nonoptional(), node.checks);
    case "default": return withChecks(toZod(node.inner!).default(node.defaultValue as never), node.checks);
    case "prefault": return withChecks(toZod(node.inner!).prefault(node.defaultValue as never), node.checks);
    case "catch": return withChecks(toZod(node.inner!).catch(node.catchValue as never), node.checks);
    case "readonly": return toZod(node.inner!).readonly();
    case "custom": return realZod.custom(node.fn as never, node.params as never);
    case "transform": return realZod.transform(node.fn as (value: unknown) => unknown);
    case "pipe": {
      const input = node.in!;
      const output = node.out!;
      if (input.kind === "transform" && output.kind !== "transform") return withChecks(realZod.preprocess(input.fn as (value: unknown) => unknown, toZod(output)), node.checks);
      if (output.kind === "transform") return withChecks(toZod(input).transform(output.fn as (value: unknown) => unknown), node.checks);
      return withChecks(toZod(input).pipe(toZod(output) as never), node.checks);
    }
  }
}

export function toZod(node: SchemaNode): RealSchema {
  return remember(node, () => {
    const schema = build(node);
    return node.metadata ? schema.meta(node.metadata) : schema;
  });
}
