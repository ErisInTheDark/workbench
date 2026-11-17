/*
 * The `z` namespace: zod's whole API as types, with its schema builders backed by compiled schema nodes.
 * Exports:
 * - every zod type (`infer`, `input`, `output`, `ZodType`, `core`...), unchanged.
 * - schema builders (`object`, `string`, `literal`, `enum`, `record`, `lazy`, `preprocess`, formats, `iso`...) making nodes.
 * - ZodObject: zod's type, and an `instanceof` that recognises object nodes.
 * - ZodError, prettifyError, NEVER, globalRegistry, toJSONSchema: real zod, accepting nodes where schemas go.
 */
import type { core, z as zod } from "zod";

import SchemaNode, { isSchemaNode, schemaBuilders } from "./SchemaNode.ts";
import { realZod } from "./schema-zod.ts";

export type * from "zod";
export { ZodError, prettifyError, NEVER, globalRegistry } from "zod";

/** Nodes implement zod's builder contracts; this is the one place their types are claimed. */
const builders = schemaBuilders as unknown as typeof zod;

export const object = builders.object;
export const strictObject = builders.strictObject;
export const looseObject = builders.looseObject;
export const string = builders.string;
export const number = builders.number;
export const int = builders.int;
export const boolean = builders.boolean;
const nullSchema = builders.null;
const undefinedSchema = builders.undefined;
export { nullSchema as null, undefinedSchema as undefined };
export const unknown = builders.unknown;
export const any = builders.any;
export const never = builders.never;
export const literal = builders.literal;
const enumSchema = builders.enum;
export { enumSchema as enum };
export const array = builders.array;
export const tuple = builders.tuple;
export const union = builders.union;
export const discriminatedUnion = builders.discriminatedUnion;
export const record = builders.record;
export const partialRecord = builders.partialRecord;
export const lazy = builders.lazy;
export const preprocess = builders.preprocess;
export const optional = builders.optional;
export const nullable = builders.nullable;
export const custom = builders.custom;
export const json = builders.json;
export const uuid = builders.uuid;
export const url = builders.url;
export const email = builders.email;
export const ipv4 = builders.ipv4;
export const ipv6 = builders.ipv6;
export const iso = builders.iso;
export const toJSONSchema = builders.toJSONSchema;

export type ZodObject<Shape extends core.$ZodShape = core.$ZodLooseShape, Config extends core.$ZodObjectConfig = core.$strip> = zod.ZodObject<Shape, Config>;
export const ZodObject = {
  [Symbol.hasInstance]: (value: unknown) => isSchemaNode(value) ? (value as SchemaNode).kind === "object" : value instanceof realZod.ZodObject,
} as unknown as typeof zod.ZodObject;
