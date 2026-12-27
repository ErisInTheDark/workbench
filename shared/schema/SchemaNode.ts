/*
 * Exports:
 * - SchemaKind: every schema shape the compiler builds; "leaf" defers one value to a real zod schema, "zod" wraps one whole.
 * - SchemaCheck: one ordered bound, rewrite or refinement on a schema.
 * - schemaBuilders: zod's builder functions (`z.object`, `z.string`...) making nodes.
 * - schemaFallbacks: zod members nodes lacked and borrowed from real zod, by name, so far.
 * - isSchemaNode: whether a value is a node, from any module generation.
 * - default SchemaNode: one schema as plain data with zod's methods once on a shared prototype; parsing compiles the
 *   schema's tree on first use and asks real zod only to explain failures.
 */
import { SCHEMA_FAIL, compileSchema } from "./schema-compiler.ts";
import { compiledRejectionAccepted, shadowAccepted } from "./schema-shadow.ts";
import { realZod, toZod } from "./schema-zod.ts";

export type SchemaKind =
  | "string" | "number" | "boolean" | "null" | "undefined" | "unknown" | "any" | "never" | "literal" | "enum"
  | "leaf" | "zod" | "optional" | "nullable" | "nonoptional" | "default" | "prefault" | "catch" | "readonly"
  | "array" | "tuple" | "object" | "union" | "discriminatedUnion" | "record" | "lazy" | "custom" | "transform" | "pipe";

export interface SchemaCheck {
  kind: "min" | "max" | "length" | "gt" | "lt" | "int" | "trim" | "lower" | "upper" | "regex" | "startsWith" | "endsWith"
    | "includes" | "refine" | "superRefine" | "overwrite" | "zod";
  value?: unknown;
  params?: unknown;
}

type RealSchema = realZod.ZodType;
type Shape = Record<string, SchemaNode>;
type ObjectMode = "strip" | "strict" | "passthrough" | "catchall";
type ParseResult = { success: true; data: unknown } | { success: false; error: realZod.ZodError };

interface SchemaData {
  checks?: readonly SchemaCheck[];
  params?: unknown;
  metadata?: Record<string, unknown>;
  shape?: Shape;
  mode?: ObjectMode;
  catchallType?: SchemaNode;
  values?: readonly unknown[];
  element?: SchemaNode;
  items?: readonly SchemaNode[];
  options?: readonly SchemaNode[];
  discriminator?: string;
  keyType?: SchemaNode;
  valueType?: SchemaNode;
  /** An enum-keyed record that may omit keys (`z.partialRecord`). */
  optionalKeys?: boolean;
  inner?: SchemaNode;
  defaultValue?: unknown;
  catchValue?: unknown;
  getter?: () => unknown;
  fn?: (...args: never[]) => unknown;
  in?: SchemaNode;
  out?: SchemaNode;
  schema?: RealSchema;
  build?: (zod: typeof realZod) => RealSchema;
}

const fallbacks = new Map<string, number>();
export function schemaFallbacks(): ReadonlyMap<string, number> {
  return fallbacks;
}

/** Data is defined, never assigned: names like `options` are also prototype getters. */
function defineData(target: object, data: object) {
  for (const key of Object.keys(data)) {
    Object.defineProperty(target, key, { value: (data as Record<string, unknown>)[key], writable: true, enumerable: true, configurable: true });
  }
}

export default class SchemaNode {
  declare readonly kind: SchemaKind;
  declare readonly checks?: readonly SchemaCheck[];
  declare readonly params?: unknown;
  declare readonly metadata?: Record<string, unknown>;
  declare readonly shape?: Shape;
  declare readonly mode?: ObjectMode;
  declare readonly catchallType?: SchemaNode;
  declare readonly values?: readonly unknown[];
  declare readonly element?: SchemaNode;
  declare readonly items?: readonly SchemaNode[];
  declare readonly options?: readonly SchemaNode[];
  declare readonly discriminator?: string;
  declare readonly keyType?: SchemaNode;
  declare readonly valueType?: SchemaNode;
  declare readonly optionalKeys?: boolean;
  declare readonly inner?: SchemaNode;
  declare readonly defaultValue?: unknown;
  declare readonly catchValue?: unknown;
  declare readonly getter?: () => unknown;
  declare readonly fn?: (...args: never[]) => unknown;
  declare readonly in?: SchemaNode;
  declare readonly out?: SchemaNode;
  declare readonly schema?: RealSchema;
  declare readonly build?: (zod: typeof realZod) => RealSchema;

  constructor(kind: SchemaKind, data: SchemaData = {}) {
    defineData(this, { kind, ...data });
  }

  /** A copy with some data replaced; nodes never change after construction. */
  derive(data: SchemaData): SchemaNode {
    const copy = Object.create(SchemaNode.prototype) as SchemaNode;
    defineData(copy, this);
    defineData(copy, data);
    return copy;
  }

  resolveLazy(): SchemaNode {
    let target = lazyTargets.get(this);
    if (!target) {
      target = lift(this.getter!());
      lazyTargets.set(this, target);
    }
    return target;
  }

  safeParse(input: unknown): ParseResult {
    const output = compileSchema(this)(input);
    if (output !== SCHEMA_FAIL) {
      shadowAccepted(this, input, output);
      return { success: true, data: output };
    }
    // Real zod explains the failure; should it accept instead, its answer wins.
    const result = toZod(this).safeParse(input) as ParseResult;
    if (result.success) compiledRejectionAccepted(this, input);
    return result;
  }

  parse(input: unknown) {
    const result = this.safeParse(input);
    if (result.success) return result.data;
    throw result.error;
  }

  async safeParseAsync(input: unknown) {
    return await toZod(this).safeParseAsync(input);
  }

  async parseAsync(input: unknown) {
    return await toZod(this).parseAsync(input);
  }

  optional() { return new SchemaNode("optional", { inner: this }); }
  nullable() { return new SchemaNode("nullable", { inner: this }); }
  nullish() { return new SchemaNode("optional", { inner: new SchemaNode("nullable", { inner: this }) }); }
  nonoptional() { return new SchemaNode("nonoptional", { inner: this }); }
  default(value: unknown) { return new SchemaNode("default", { inner: this, defaultValue: value }); }
  prefault(value: unknown) { return new SchemaNode("prefault", { inner: this, defaultValue: value }); }
  catch(value: unknown) { return new SchemaNode("catch", { inner: this, catchValue: value }); }
  readonly() { return new SchemaNode("readonly", { inner: this }); }
  array() { return new SchemaNode("array", { element: this }); }
  or(other: unknown) { return new SchemaNode("union", { options: [this, lift(other)] }); }
  transform(fn: (value: never, context: never) => unknown) {
    return new SchemaNode("pipe", { in: this, out: new SchemaNode("transform", { fn }) });
  }
  pipe(target: unknown) { return new SchemaNode("pipe", { in: this, out: lift(target) }); }
  brand() { return this; }
  describe(description: string) { return this.derive({ metadata: { ...this.metadata, description } }); }
  meta(metadata?: Record<string, unknown>) {
    return metadata === undefined ? this.metadata : this.derive({ metadata: { ...this.metadata, ...metadata } });
  }
  get description() { return this.metadata?.description; }
  isOptional() { return this.safeParse(undefined).success; }
  isNullable() { return this.safeParse(null).success; }
  unwrap() { return this.kind === "lazy" ? this.resolveLazy() : this.inner ?? this.element; }

  refine(fn: (value: never) => unknown, params?: unknown) { return withCheck(this, { kind: "refine", value: fn, params }); }
  superRefine(fn: (value: never, context: never) => void) { return withCheck(this, { kind: "superRefine", value: fn }); }
  overwrite(fn: (value: never) => unknown) { return withCheck(this, { kind: "overwrite", value: fn }); }
  min(value: number, params?: unknown) { return withCheck(this, { kind: "min", value, params }); }
  max(value: number, params?: unknown) { return withCheck(this, { kind: "max", value, params }); }
  length(value: number, params?: unknown) { return withCheck(this, { kind: "length", value, params }); }
  nonempty(params?: unknown) { return this.min(1, params); }
  gte(value: number, params?: unknown) { return this.min(value, params); }
  lte(value: number, params?: unknown) { return this.max(value, params); }
  gt(value: number, params?: unknown) { return withCheck(this, { kind: "gt", value, params }); }
  lt(value: number, params?: unknown) { return withCheck(this, { kind: "lt", value, params }); }
  positive(params?: unknown) { return this.gt(0, params); }
  nonnegative(params?: unknown) { return this.min(0, params); }
  negative(params?: unknown) { return this.lt(0, params); }
  nonpositive(params?: unknown) { return this.max(0, params); }
  int() { return withCheck(this, { kind: "int" }); }
  finite() { return this; }
  trim() { return withCheck(this, { kind: "trim" }); }
  toLowerCase() { return withCheck(this, { kind: "lower" }); }
  toUpperCase() { return withCheck(this, { kind: "upper" }); }
  regex(pattern: RegExp, params?: unknown) { return withCheck(this, { kind: "regex", value: pattern, params }); }
  startsWith(value: string, params?: unknown) { return withCheck(this, { kind: "startsWith", value, params }); }
  endsWith(value: string, params?: unknown) { return withCheck(this, { kind: "endsWith", value, params }); }
  includes(value: string, params?: unknown) { return withCheck(this, { kind: "includes", value, params }); }
  multipleOf(value: number, params?: unknown) { return withZodCheck(this, zod => zod.number().multipleOf(value, params as never)); }
  // dxlint-ignore-start es-no-deprecated -- only the string forms carry their format as a check withZodCheck can copy
  url(params?: unknown) { return withZodCheck(this, zod => zod.string().url(params as never)); }
  uuid(params?: unknown) { return withZodCheck(this, zod => zod.string().uuid(params as never)); }
  email(params?: unknown) { return withZodCheck(this, zod => zod.string().email(params as never)); }
  datetime(params?: unknown) { return withZodCheck(this, zod => zod.string().datetime(params as never)); }
  // dxlint-ignore-end

  strict() { return this.derive({ mode: "strict" }); }
  passthrough() { return this.derive({ mode: "passthrough" }); }
  loose() { return this.derive({ mode: "passthrough" }); }
  strip() { return this.derive({ mode: "strip" }); }
  catchall(schema: unknown) { return this.derive({ mode: "catchall", catchallType: lift(schema) }); }
  extend(shape: Record<string, unknown>) { return this.derive({ shape: { ...this.shape, ...liftShape(shape) } }); }
  safeExtend(shape: Record<string, unknown>) { return this.extend(shape); }
  merge(other: SchemaNode) { return this.derive({ shape: { ...this.shape, ...other.shape }, mode: other.mode }); }
  pick(mask: Record<string, unknown>) { return this.derive({ shape: filterShape(this.shape!, key => Boolean(mask[key])) }); }
  omit(mask: Record<string, unknown>) { return this.derive({ shape: filterShape(this.shape!, key => !mask[key]) }); }
  partial(mask?: Record<string, unknown>) {
    const shape = Object.fromEntries(Object.entries(this.shape!).map(([key, value]) => (
      [key, !mask || mask[key] ? new SchemaNode("optional", { inner: value }) : value]
    )));
    return this.derive({ shape });
  }
  keyof() { return new SchemaNode("enum", { values: Object.keys(this.shape!) }); }
  get enum() { return Object.fromEntries((this.values ?? []).map(value => [value, value])); }

  toJSONSchema(params?: unknown) { return toZod(this).toJSONSchema(params as never); }
  get "~standard"() { return toZod(this)["~standard"]; }
  get _zod() { return toZod(this)._zod; }
  get def() { return toZod(this).def; }
  // dxlint-ignore es-no-deprecated -- mirrors zod's api
  get _def() { return toZod(this)._def; }
  get type() { return toZod(this).type; }
}

/** Enum options are its values; union nodes own their `options` data, which shadows this. */
Object.defineProperty(SchemaNode.prototype, "options", {
  get(this: SchemaNode) { return this.kind === "enum" ? this.values : (toZod(this) as unknown as { options: unknown }).options; },
  configurable: true,
});

/** Parse methods are often passed detached (`items.map(Schema.parse)`), so each binds to its schema on first read. */
for (const key of ["parse", "safeParse", "parseAsync", "safeParseAsync"] as const) {
  const method = Object.getOwnPropertyDescriptor(SchemaNode.prototype, key)!.value as (this: SchemaNode, input: unknown) => unknown;
  Object.defineProperty(SchemaNode.prototype, key, {
    get(this: SchemaNode) {
      const bound = method.bind(this);
      Object.defineProperty(this, key, { value: bound, writable: true, configurable: true });
      return bound;
    },
    configurable: true,
  });
}

/** Data a node of another kind simply lacks; reading it must never reach the zod fallback below. */
const DATA_KEYS: ReadonlySet<string> = new Set<keyof SchemaData>([
  "checks", "params", "metadata", "shape", "mode", "catchallType", "values", "element", "items", "options", "discriminator",
  "keyType", "valueType", "optionalKeys", "inner", "defaultValue", "catchValue", "getter", "fn", "in", "out", "schema", "build",
]);

/** zod members nodes lack come from the real schema, so every zod API still works; each use is counted. */
Object.setPrototypeOf(SchemaNode.prototype, new Proxy(Object.prototype, {
  get(target, key, receiver) {
    if (typeof key === "symbol" || key in target || key === "then" || key === "toJSON") return Reflect.get(target, key, receiver) as unknown;
    if (DATA_KEYS.has(key)) return undefined;
    fallbacks.set(key, (fallbacks.get(key) ?? 0) + 1);
    const real = toZod(receiver as SchemaNode) as unknown as Record<string, unknown>;
    const value = real[key];
    if (typeof value !== "function") return value;
    return (...args: unknown[]) => {
      const result = (value as (...values: unknown[]) => unknown).apply(real, args.map(arg => isSchemaNode(arg) ? toZod(arg) : arg));
      return result instanceof realZod.ZodType ? new SchemaNode("zod", { schema: result }) : result;
    };
  },
}));

const lazyTargets = new WeakMap<SchemaNode, SchemaNode>();

function withCheck(node: SchemaNode, check: SchemaCheck) {
  return node.derive({ checks: [...(node.checks ?? []), check] });
}

/** A check zod owns: the value is validated by the matching real zod check, built once. */
function withZodCheck(node: SchemaNode, build: (zod: typeof realZod) => RealSchema) {
  return withCheck(node, { kind: "zod", value: build });
}

/** A brand, not `instanceof`: nodes outlive the module generation that built them, and reloads build a new class. */
const SCHEMA_NODE = Symbol.for("workbench.schemaNode");
Object.defineProperty(SchemaNode.prototype, SCHEMA_NODE, { value: true });

export function isSchemaNode(value: unknown): value is SchemaNode {
  return typeof value === "object" && value !== null && (value as { [SCHEMA_NODE]?: unknown })[SCHEMA_NODE] === true;
}

function lift(value: unknown): SchemaNode {
  if (isSchemaNode(value)) return value;
  if (value instanceof realZod.ZodType) return new SchemaNode("zod", { schema: value });
  throw new TypeError("Expected a schema.");
}

function liftShape(shape: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, lift(value)]));
}

function filterShape(shape: Shape, keep: (key: string) => boolean) {
  return Object.fromEntries(Object.entries(shape).filter(([key]) => keep(key)));
}

const leaf = (build: (zod: typeof realZod) => RealSchema) => new SchemaNode("leaf", { build });
/** zod's own reading of an enum argument, so TypeScript enum objects drop their reverse mappings the same way. */
const enumValues = (values: unknown) => Array.isArray(values) ? values : realZod.util.getEnumValues(values as never);

/** Real-zod values passed to builders (arguments, not schemas) are converted back where zod needs them. */
const toZodArgument = (value: unknown): unknown => isSchemaNode(value) ? toZod(value)
  : Array.isArray(value) ? value.map(toZodArgument) : value;

export const schemaBuilders = {
  object: (shape: Record<string, unknown> = {}) => new SchemaNode("object", { shape: liftShape(shape), mode: "strip" }),
  strictObject: (shape: Record<string, unknown> = {}) => new SchemaNode("object", { shape: liftShape(shape), mode: "strict" }),
  looseObject: (shape: Record<string, unknown> = {}) => new SchemaNode("object", { shape: liftShape(shape), mode: "passthrough" }),
  string: (params?: unknown) => new SchemaNode("string", { params }),
  number: (params?: unknown) => new SchemaNode("number", { params }),
  int: () => new SchemaNode("number", { checks: [{ kind: "int" }] }),
  boolean: () => new SchemaNode("boolean"),
  null: () => new SchemaNode("null"),
  undefined: () => new SchemaNode("undefined"),
  unknown: () => new SchemaNode("unknown"),
  any: () => new SchemaNode("any"),
  never: () => new SchemaNode("never"),
  literal: (value: unknown) => new SchemaNode("literal", { values: Array.isArray(value) ? value : [value] }),
  enum: (values: unknown) => new SchemaNode("enum", { values: enumValues(values) }),
  array: (element: unknown) => new SchemaNode("array", { element: lift(element) }),
  tuple: (items: readonly unknown[], rest?: unknown) => rest === undefined
    ? new SchemaNode("tuple", { items: items.map(lift) })
    : new SchemaNode("zod", { schema: realZod.tuple(items.map(toZodArgument) as never, toZod(lift(rest))) }),
  union: (options: readonly unknown[]) => new SchemaNode("union", { options: options.map(lift) }),
  discriminatedUnion: (discriminator: string, options: readonly unknown[]) => new SchemaNode("discriminatedUnion", { discriminator, options: options.map(lift) }),
  record: (keyType: unknown, valueType: unknown) => new SchemaNode("record", { keyType: lift(keyType), valueType: lift(valueType) }),
  partialRecord: (keyType: unknown, valueType: unknown) => new SchemaNode("record", { keyType: lift(keyType), valueType: lift(valueType), optionalKeys: true }),
  lazy: (getter: () => unknown) => new SchemaNode("lazy", { getter }),
  preprocess: (fn: (value: never, context: never) => unknown, schema: unknown) => new SchemaNode("pipe", { in: new SchemaNode("transform", { fn }), out: lift(schema) }),
  optional: (schema: unknown) => new SchemaNode("optional", { inner: lift(schema) }),
  nullable: (schema: unknown) => new SchemaNode("nullable", { inner: lift(schema) }),
  custom: (fn?: (value: never) => unknown, params?: unknown) => new SchemaNode("custom", { fn, params }),
  json: () => leaf(zod => zod.json()),
  uuid: (params?: unknown) => leaf(zod => zod.uuid(params as never)),
  url: (params?: unknown) => leaf(zod => zod.url(params as never)),
  email: (params?: unknown) => leaf(zod => zod.email(params as never)),
  ipv4: (params?: unknown) => leaf(zod => zod.ipv4(params as never)),
  ipv6: (params?: unknown) => leaf(zod => zod.ipv6(params as never)),
  iso: {
    datetime: (params?: unknown) => leaf(zod => zod.iso.datetime(params as never)),
    date: (params?: unknown) => leaf(zod => zod.iso.date(params as never)),
    time: (params?: unknown) => leaf(zod => zod.iso.time(params as never)),
    duration: (params?: unknown) => leaf(zod => zod.iso.duration(params as never)),
  },
  toJSONSchema: (schema: unknown, params?: unknown) => realZod.toJSONSchema(isSchemaNode(schema) ? toZod(schema) : schema as RealSchema, params as never),
};
