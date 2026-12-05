/*
 * Exports:
 * - ZodSchemaConformance: repaired value and paths substituted from trusted defaults.
 * - ZodSchemaRepair: fallback-free repair result, separating discarded data from harmless drift.
 * - conformToZodSchema: repair schema nodes with optional trusted defaults, preserving valid siblings and a repairable
 *   value's own discriminated union branch.
 */
import { z } from "../schema/index.ts";
import SchemaNode, { isSchemaNode } from "../schema/SchemaNode.ts";
import { realZod } from "../schema/schema-zod.ts";

export interface ZodSchemaConformance<TValue> {
  data: TValue;
  fallbackPaths: PropertyKey[][];
  repairedPaths: PropertyKey[][];
}

export type ZodSchemaRepair<TValue> = {
  repairedPaths: PropertyKey[][];
  discardedPaths: PropertyKey[][];
} & ({ success: true; data: TValue } | { success: false });

type ZodSchema = z.ZodType;
const NO_DEFAULT = Symbol("no schema default");

/** The structure repair descends through, read from a compiled schema node or a real zod schema alike. */
type SchemaView =
  | { kind: "object"; shape: Readonly<Record<string, ZodSchema>> }
  | { kind: "array"; element: ZodSchema }
  | { kind: "record"; keyType: ZodSchema; valueType: ZodSchema }
  | { kind: "union"; options: readonly ZodSchema[]; discriminator: string | null }
  | { kind: "pipe"; in: ZodSchema; out: ZodSchema; preprocess: boolean }
  | { kind: "wrapper"; inner: ZodSchema }
  | { kind: "other" };

const asSchema = (schema: unknown) => schema as ZodSchema;
const WRAPPER_NODES: ReadonlySet<SchemaNode["kind"]> = new Set(["optional", "nullable", "default", "prefault", "nonoptional", "catch", "readonly", "lazy"]);

function nodeView(node: SchemaNode): SchemaView {
  switch (node.kind) {
    case "zod": return zodView(node.schema!);
    case "object": return { kind: "object", shape: node.shape! as unknown as Record<string, ZodSchema> };
    case "array": return { kind: "array", element: asSchema(node.element) };
    case "record": return { kind: "record", keyType: asSchema(node.keyType), valueType: asSchema(node.valueType) };
    case "union": return { kind: "union", options: node.options!.map(asSchema), discriminator: null };
    case "discriminatedUnion": return { kind: "union", options: node.options!.map(asSchema), discriminator: node.discriminator! };
    case "pipe": return { kind: "pipe", in: asSchema(node.in), out: asSchema(node.out), preprocess: node.in!.kind === "transform" };
    default: return WRAPPER_NODES.has(node.kind) ? { kind: "wrapper", inner: asSchema(node.unwrap()) } : { kind: "other" };
  }
}

function zodView(schema: realZod.ZodType): SchemaView {
  if (schema instanceof realZod.ZodObject) return { kind: "object", shape: schema.shape as Record<string, ZodSchema> };
  if (schema instanceof realZod.ZodArray) return { kind: "array", element: asSchema(schema.element) };
  if (schema instanceof realZod.ZodRecord) return { kind: "record", keyType: asSchema(schema.keyType), valueType: asSchema(schema.valueType) };
  if (schema instanceof realZod.ZodUnion) {
    const discriminator = schema instanceof realZod.ZodDiscriminatedUnion ? schema.def.discriminator : null;
    return { kind: "union", options: schema.options.map(asSchema), discriminator };
  }
  if (schema instanceof realZod.ZodPipe) return { kind: "pipe", in: asSchema(schema.in), out: asSchema(schema.out), preprocess: schema.in instanceof realZod.ZodTransform };
  if (
    schema instanceof realZod.ZodOptional
    || schema instanceof realZod.ZodNullable
    || schema instanceof realZod.ZodDefault
    || schema instanceof realZod.ZodPrefault
    || schema instanceof realZod.ZodNonOptional
    || schema instanceof realZod.ZodSuccess
    || schema instanceof realZod.ZodCatch
    || schema instanceof realZod.ZodReadonly
    || schema instanceof realZod.ZodLazy
  ) return { kind: "wrapper", inner: asSchema(schema.unwrap()) };
  return { kind: "other" };
}

function view(schema: ZodSchema): SchemaView {
  return isSchemaNode(schema) ? nodeView(schema) : zodView(schema as unknown as realZod.ZodType);
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function addRepair(repairedPaths: PropertyKey[][], path: PropertyKey[]) {
  if (repairedPaths.some((candidate) => candidate.length === path.length && candidate.every((part, index) => Object.is(part, path[index])))) return;
  repairedPaths.push(path);
}

function fallbackValue(
  fallback: unknown,
  path: PropertyKey[],
  repairedPaths: PropertyKey[][],
  fallbackPaths: PropertyKey[][],
) {
  addRepair(repairedPaths, path);
  addRepair(fallbackPaths, path);
  return fallback;
}

function conformObject(
  schema: ZodSchema,
  structure: Extract<SchemaView, { kind: "object" }>,
  value: unknown,
  fallback: unknown,
  path: PropertyKey[],
  repairedPaths: PropertyKey[][],
  fallbackPaths: PropertyKey[][],
  discardedPaths: PropertyKey[][],
) {
  if (!isRecord(value) || (fallback !== NO_DEFAULT && !isRecord(fallback))) {
    return fallbackValue(fallback, path, repairedPaths, fallbackPaths);
  }
  const candidate: Record<PropertyKey, unknown> = { ...value };
  for (const [key, childSchema] of Object.entries(structure.shape)) {
    const childPath = [...path, key];
    const child = conformInput(childSchema, value[key],
      isRecord(fallback) ? fallback[key] : NO_DEFAULT, childPath, repairedPaths, fallbackPaths, discardedPaths);
    if (child === NO_DEFAULT && childSchema.safeParse(undefined).success) {
      delete candidate[key];
      addRepair(discardedPaths, childPath);
    } else if (child === undefined && (!isRecord(fallback) || !Object.hasOwn(fallback, key))) delete candidate[key];
    else candidate[key] = child;
  }

  const firstAttempt = schema.safeParse(candidate);
  if (firstAttempt.success) return candidate;
  for (const issue of firstAttempt.error.issues) {
    if (issue.code !== "unrecognized_keys" || issue.path.length) continue;
    for (const key of issue.keys) {
      delete candidate[key];
      addRepair(repairedPaths, [...path, key]);
    }
  }
  return schema.safeParse(candidate).success
    ? candidate
    : fallbackValue(fallback, path, repairedPaths, fallbackPaths);
}

function conformArray(
  schema: ZodSchema,
  structure: Extract<SchemaView, { kind: "array" }>,
  value: unknown,
  fallback: unknown,
  path: PropertyKey[],
  repairedPaths: PropertyKey[][],
  fallbackPaths: PropertyKey[][],
  discardedPaths: PropertyKey[][],
) {
  if (!Array.isArray(value) || (fallback !== NO_DEFAULT && !Array.isArray(fallback))) {
    return fallbackValue(fallback, path, repairedPaths, fallbackPaths);
  }
  const elementSchema = structure.element;
  const candidate = value.flatMap((item, index) => {
    if (elementSchema.safeParse(item).success) return [item];
    if (Array.isArray(fallback) && index < fallback.length) {
      return [conformInput(elementSchema, item, fallback[index], [...path, index], repairedPaths, fallbackPaths, discardedPaths)];
    }
    // Without a default entry, the entry is its own template: only fallback-free repairs, such as
    // dropping unrecognized keys, can apply. Anything still invalid is dropped.
    const entryRepairs: PropertyKey[][] = [];
    const entryFallbacks: PropertyKey[][] = [];
    const entryDiscards: PropertyKey[][] = [];
    const repaired = conformInput(elementSchema, item, fallback === NO_DEFAULT ? NO_DEFAULT : item,
      [...path, index], entryRepairs, entryFallbacks, entryDiscards);
    if (elementSchema.safeParse(repaired).success) {
      for (const repairedPath of entryRepairs) addRepair(repairedPaths, repairedPath);
      for (const fallbackPath of entryFallbacks) addRepair(fallbackPaths, fallbackPath);
      for (const discardedPath of entryDiscards) addRepair(discardedPaths, discardedPath);
      return [repaired];
    }
    addRepair(repairedPaths, [...path, index]);
    addRepair(discardedPaths, [...path, index]);
    return [];
  });
  return schema.safeParse(candidate).success
    ? candidate
    : fallbackValue(fallback, path, repairedPaths, fallbackPaths);
}

function conformRecord(
  schema: ZodSchema,
  structure: Extract<SchemaView, { kind: "record" }>,
  value: unknown,
  fallback: unknown,
  path: PropertyKey[],
  repairedPaths: PropertyKey[][],
  fallbackPaths: PropertyKey[][],
  discardedPaths: PropertyKey[][],
) {
  if (!isRecord(value) || (fallback !== NO_DEFAULT && !isRecord(fallback))) {
    return fallbackValue(fallback, path, repairedPaths, fallbackPaths);
  }
  const { keyType: keySchema, valueType: valueSchema } = structure;
  const candidate: Record<PropertyKey, unknown> = { ...value };
  for (const key of Reflect.ownKeys(candidate)) {
    if (!keySchema.safeParse(key).success) {
      delete candidate[key];
      addRepair(repairedPaths, [...path, key]);
      addRepair(discardedPaths, [...path, key]);
      continue;
    }
    if (valueSchema.safeParse(candidate[key]).success) continue;
    if (isRecord(fallback) && Object.hasOwn(fallback, key)) {
      candidate[key] = conformInput(valueSchema, candidate[key], fallback[key], [...path, key],
        repairedPaths, fallbackPaths, discardedPaths);
    } else if (fallback === NO_DEFAULT) {
      const child = conformInput(valueSchema, candidate[key], NO_DEFAULT, [...path, key],
        repairedPaths, fallbackPaths, discardedPaths);
      if (child !== NO_DEFAULT && valueSchema.safeParse(child).success) candidate[key] = child;
      else {
        delete candidate[key];
        addRepair(discardedPaths, [...path, key]);
      }
    } else {
      delete candidate[key];
      addRepair(repairedPaths, [...path, key]);
    }
  }
  return schema.safeParse(candidate).success
    ? candidate
    : fallbackValue(fallback, path, repairedPaths, fallbackPaths);
}

/** The discriminated union option the value's own discriminator selects. */
function discriminatedOption(structure: Extract<SchemaView, { kind: "union" }>, value: unknown) {
  const { discriminator } = structure;
  if (!discriminator || !isRecord(value)) return null;
  return structure.options.find((option) => {
    const optionView = view(option);
    return optionView.kind === "object" && optionView.shape[discriminator]?.safeParse(value[discriminator]).success;
  }) ?? null;
}

function conformUnion(
  schema: ZodSchema,
  structure: Extract<SchemaView, { kind: "union" }>,
  value: unknown,
  fallback: unknown,
  path: PropertyKey[],
  repairedPaths: PropertyKey[][],
  fallbackPaths: PropertyKey[][],
  discardedPaths: PropertyKey[][],
) {
  if (fallback === NO_DEFAULT) {
    const matched = discriminatedOption(structure, value);
    const options = structure.discriminator ? (matched ? [matched] : []) : structure.options;
    for (const option of options) {
      const repairs: PropertyKey[][] = [];
      const discards: PropertyKey[][] = [];
      const candidate = conformInput(option, value, NO_DEFAULT, path, repairs, [], discards);
      if (!schema.safeParse(candidate).success) continue;
      for (const repair of repairs) addRepair(repairedPaths, repair);
      for (const discard of discards) addRepair(discardedPaths, discard);
      return candidate;
    }
    return fallbackValue(NO_DEFAULT, path, repairedPaths, fallbackPaths);
  }
  const fallbackOption = structure.options.find((option) => option.safeParse(fallback).success);
  const valueOption = discriminatedOption(structure, value);
  if (valueOption && valueOption !== fallbackOption) {
    const repairs: PropertyKey[][] = [];
    const candidate = conformInput(valueOption, value, NO_DEFAULT, path, repairs, [], []);
    if (schema.safeParse(candidate).success) {
      for (const repair of repairs) addRepair(repairedPaths, repair);
      return candidate;
    }
  }
  if (!fallbackOption) return fallbackValue(fallback, path, repairedPaths, fallbackPaths);
  const candidate = conformInput(fallbackOption, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
  return schema.safeParse(candidate).success
    ? candidate
    : fallbackValue(fallback, path, repairedPaths, fallbackPaths);
}

function conformInput(
  schema: ZodSchema,
  value: unknown,
  fallback: unknown,
  path: PropertyKey[],
  repairedPaths: PropertyKey[][],
  fallbackPaths: PropertyKey[][],
  discardedPaths: PropertyKey[][],
): unknown {
  if (schema.safeParse(value).success) return value;
  const structure = view(schema);
  switch (structure.kind) {
    case "object": return conformObject(schema, structure, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
    case "array": return conformArray(schema, structure, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
    case "record": return conformRecord(schema, structure, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
    case "union": return conformUnion(schema, structure, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
    case "pipe": {
      // A preprocess rewrites the raw value first, so repair descends into its output schema.
      const preprocessed = structure.preprocess ? structure.in.safeParse(value) : null;
      const candidate = preprocessed?.success
        ? conformInput(structure.out, preprocessed.data, fallback, path, repairedPaths, fallbackPaths, discardedPaths)
        : conformInput(structure.in, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
      return schema.safeParse(candidate).success
        ? candidate
        : fallbackValue(fallback, path, repairedPaths, fallbackPaths);
    }
    case "wrapper": {
      const candidate = conformInput(structure.inner, value, fallback, path, repairedPaths, fallbackPaths, discardedPaths);
      return schema.safeParse(candidate).success
        ? candidate
        : fallbackValue(fallback, path, repairedPaths, fallbackPaths);
    }
    case "other": return fallbackValue(fallback, path, repairedPaths, fallbackPaths);
  }
}

export function conformToZodSchema<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
  defaults: z.input<TSchema>,
): ZodSchemaConformance<z.output<TSchema>>;
export function conformToZodSchema<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
): ZodSchemaRepair<z.output<TSchema>>;
export function conformToZodSchema<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
  defaults?: z.input<TSchema>,
): ZodSchemaConformance<z.output<TSchema>> | ZodSchemaRepair<z.output<TSchema>> {
  if (arguments.length < 3) {
    const parsed = schema.safeParse(value);
    if (parsed.success) return { success: true, data: parsed.data, repairedPaths: [], discardedPaths: [] };
    const repairedPaths: PropertyKey[][] = [];
    const discardedPaths: PropertyKey[][] = [];
    const candidate = conformInput(schema, value, NO_DEFAULT, [], repairedPaths, [], discardedPaths);
    const result = schema.safeParse(candidate);
    return result.success
      ? { success: true, data: result.data, repairedPaths, discardedPaths }
      : { success: false, repairedPaths, discardedPaths };
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return { data: parsed.data, fallbackPaths: [], repairedPaths: [] };

  const parsedDefaults = schema.safeParse(defaults);
  if (!parsedDefaults.success) throw parsedDefaults.error;

  const repairedPaths: PropertyKey[][] = [];
  const fallbackPaths: PropertyKey[][] = [];
  const candidate = conformInput(schema, value, defaults, [], repairedPaths, fallbackPaths, []);
  const conformed = schema.safeParse(candidate);
  if (conformed.success) return { data: conformed.data, fallbackPaths, repairedPaths };
  addRepair(repairedPaths, []);
  addRepair(fallbackPaths, []);
  return { data: parsedDefaults.data, fallbackPaths, repairedPaths };
}
