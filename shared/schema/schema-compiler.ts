/*
 * Exports:
 * - SCHEMA_FAIL: what a compiled check returns for a value its schema rejects.
 * - CompiledSchema: one schema tree as a single generated function; output, or SCHEMA_FAIL.
 * - compileSchema: the function (generated once per schema) that checks and builds a value for its whole tree; real zod where eval is forbidden.
 */
import type SchemaNode from "./SchemaNode.ts";
import type { SchemaCheck } from "./SchemaNode.ts";
import { leafSchema, toZod } from "./schema-zod.ts";

export const SCHEMA_FAIL: unique symbol = Symbol("schema fail");
export type CompiledSchema = (input: unknown) => unknown;

type Emit = (node: SchemaNode, emitter: Emitter) => string;

interface Emitter {
  fn(node: SchemaNode): string;
  constant(value: unknown): string;
  checks(node: SchemaNode): string;
  inner(node: SchemaNode, child: SchemaNode): string;
}

function shallowClone(value: unknown) {
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return [...items];
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return { ...value };
  return value;
}

/** Problems reported through a refinement or transform context only decide failure; real zod reports them. */
function failureContext(value: unknown, fail: () => void) {
  return { value, addIssue: fail, issues: { push: fail } };
}

const runtime = {
  isPlainObject: (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value),
  defaultValue: (value: unknown) => typeof value === "function" ? (value as () => unknown)() : shallowClone(value),
  catchValue(node: SchemaNode, input: unknown) {
    const fallback = node.catchValue;
    if (typeof fallback !== "function") return fallback;
    return (fallback as (context: object) => unknown)({ input, get error() { return toZod(node.inner!).safeParse(input).error; } });
  },
  zodCheck(check: SchemaCheck, value: unknown) {
    const result = leafSchema(check).safeParse(value);
    return result.success ? result.data : SCHEMA_FAIL;
  },
  zodNode(node: SchemaNode, value: unknown) {
    const result = toZod(node).safeParse(value);
    return result.success ? result.data : SCHEMA_FAIL;
  },
  refine(fn: (value: unknown) => unknown, value: unknown) {
    const passed = fn(value);
    if (passed instanceof Promise) throw new Error("Asynchronous refinements need parseAsync.");
    return Boolean(passed);
  },
  superRefine(fn: (value: unknown, context: object) => void, value: unknown) {
    let failed = false;
    fn(value, failureContext(value, () => { failed = true; }));
    return !failed;
  },
  transform(fn: (value: unknown, context: object) => unknown, value: unknown) {
    let failed = false;
    const output = fn(value, failureContext(value, () => { failed = true; }));
    if (output instanceof Promise) throw new Error("Asynchronous transforms need parseAsync.");
    return failed ? SCHEMA_FAIL : output;
  },
  lazy(node: SchemaNode, value: unknown) {
    return compileSchema(node.resolveLazy())(value);
  },
  custom: (fn: ((value: unknown) => unknown) | undefined, value: unknown) => !fn || fn(value) ? value : SCHEMA_FAIL,
};
type Runtime = typeof runtime;

const json = (value: unknown) => JSON.stringify(value);
const size = (node: SchemaNode) => node.kind === "number" ? "v" : "v.length";

const CHECKS: Readonly<Record<SchemaCheck["kind"], (check: SchemaCheck, node: SchemaNode, emitter: Emitter) => string>> = {
  min: (check, node) => `if(${size(node)}<${json(check.value)})return F;`,
  max: (check, node) => `if(${size(node)}>${json(check.value)})return F;`,
  length: (check, node) => `if(${size(node)}!==${json(check.value)})return F;`,
  gt: check => `if(!(v>${json(check.value)}))return F;`,
  lt: check => `if(!(v<${json(check.value)}))return F;`,
  int: () => `if(!Number.isSafeInteger(v))return F;`,
  trim: () => `v=v.trim();`,
  lower: () => `v=v.toLowerCase();`,
  upper: () => `v=v.toUpperCase();`,
  regex: (check, _node, emitter) => `${emitter.constant(check.value)}.lastIndex=0;if(!${emitter.constant(check.value)}.test(v))return F;`,
  startsWith: check => `if(!v.startsWith(${json(check.value)}))return F;`,
  endsWith: check => `if(!v.endsWith(${json(check.value)}))return F;`,
  includes: check => `if(!v.includes(${json(check.value)}))return F;`,
  refine: (check, _node, emitter) => `if(!R.refine(${emitter.constant(check.value)},v))return F;`,
  superRefine: (check, _node, emitter) => `if(!R.superRefine(${emitter.constant(check.value)},v))return F;`,
  overwrite: (check, _node, emitter) => `v=${emitter.constant(check.value)}(v);`,
  zod: (check, _node, emitter) => `v=R.zodCheck(${emitter.constant(check)},v);if(v===F)return F;`,
};

const after = (node: SchemaNode, emitter: Emitter) => `${emitter.checks(node)}return v;`;

/**
 * zod's `optin`/`optout`: whether a schema accepts a missing input, and whether its output may be missing. An optional
 * around an optional-in schema still runs it (so defaults apply), and an object drops an absent optional-out key that fails.
 */
function optional(node: SchemaNode, side: "in" | "out"): boolean {
  switch (node.kind) {
    case "undefined": case "optional": return true;
    case "default": case "prefault": return side === "in";
    case "nullable": case "catch": case "readonly": return optional(node.inner!, side);
    case "lazy": return optional(node.resolveLazy(), side);
    case "pipe": return optional(side === "in" ? node.in! : node.out!, side);
    case "union": case "discriminatedUnion": return node.options!.some(option => optional(option, side));
    case "zod": return node.schema!._zod[side === "in" ? "optin" : "optout"] === "optional";
    default: return false;
  }
}
const keySet = (keys: readonly string[], emitter: Emitter) => emitter.constant(new Set(keys));

function objectBody(node: SchemaNode, emitter: Emitter) {
  const shape = node.shape!;
  const keys = Object.keys(shape);
  let code = "if(!R.isPlainObject(v))return F;const o={};let x;";
  for (const key of keys) {
    const name = json(key);
    const child = shape[key];
    const failure = optional(child, "out") ? `{if(${name} in v)return F;}` : "return F;";
    // A key the input lacks stays absent when its schema yields undefined, as zod's optional keys do.
    code += `x=${emitter.fn(child)}(v[${name}]);if(x===F)${failure}else if(x!==undefined||${name} in v)o[${name}]=x;`;
  }
  if (node.mode === "strict") code += `for(const k in v)if(!${keySet(keys, emitter)}.has(k))return F;`;
  if (node.mode === "passthrough") code += `for(const k in v)if(!${keySet(keys, emitter)}.has(k))o[k]=v[k];`;
  if (node.mode === "catchall") {
    code += `for(const k in v)if(!${keySet(keys, emitter)}.has(k)){const y=${emitter.fn(node.catchallType!)}(v[k]);if(y===F)return F;o[k]=y;}`;
  }
  return `${code}v=o;${after(node, emitter)}`;
}

function unionBody(node: SchemaNode, emitter: Emitter) {
  return `${node.options!.map(option => `{const r=${emitter.fn(option)}(v);if(r!==F){v=r;${after(node, emitter)}}}`).join("")}return F;`;
}

/** Discriminator values per option; null when an option's discriminator is not a plain literal or enum. */
function discriminatorTable(node: SchemaNode) {
  const table = new Map<unknown, SchemaNode>();
  const collect = (option: SchemaNode, target: SchemaNode): boolean => {
    if (option.kind === "union" || option.kind === "discriminatedUnion") return option.options!.every(inner => collect(inner, target));
    const discriminator = option.kind === "object" ? option.shape![node.discriminator!] : undefined;
    if (!discriminator || (discriminator.kind !== "literal" && discriminator.kind !== "enum")) return false;
    for (const value of discriminator.values!) table.set(value, target);
    return true;
  };
  return node.options!.every(option => collect(option, option)) ? table : null;
}

function recordBody(node: SchemaNode, emitter: Emitter) {
  const keyType = node.keyType!;
  const value = emitter.fn(node.valueType!);
  if ((keyType.kind === "enum" || keyType.kind === "literal") && !node.optionalKeys) {
    const keys = keyType.values!.map(String);
    const each = keys.map(key => `{const x=${value}(v[${json(key)}]);if(x===F)return F;if(x!==undefined||${json(key)} in v)o[${json(key)}]=x;}`).join("");
    return `if(!R.isPlainObject(v))return F;const o={};${each}for(const k in v)if(!${keySet(keys, emitter)}.has(k))return F;v=o;${after(node, emitter)}`;
  }
  return `if(!R.isPlainObject(v))return F;const o={};for(const k of Object.keys(v)){const kk=${emitter.fn(keyType)}(k);if(kk===F)return F;`
    + `const x=${value}(v[k]);if(x===F)return F;o[kk]=x;}v=o;${after(node, emitter)}`;
}

const KINDS: Readonly<Record<SchemaNode["kind"], Emit>> = {
  string: (node, e) => `if(typeof v!=="string")return F;${after(node, e)}`,
  number: (node, e) => `if(typeof v!=="number"||!Number.isFinite(v))return F;${after(node, e)}`,
  boolean: (node, e) => `if(typeof v!=="boolean")return F;${after(node, e)}`,
  null: () => "return v===null?v:F;",
  undefined: () => "return v===undefined?v:F;",
  unknown: after,
  any: after,
  never: () => "return F;",
  literal: (node, e) => node.values!.length === 1
    ? `if(v!==${e.constant(node.values![0])})return F;${after(node, e)}`
    : `if(!${e.constant(new Set(node.values))}.has(v))return F;${after(node, e)}`,
  enum: (node, e) => `if(!${e.constant(new Set(node.values))}.has(v))return F;${after(node, e)}`,
  leaf: (node, e) => `v=R.zodNode(${e.constant(node)},v);if(v===F)return F;${after(node, e)}`,
  zod: (node, e) => `v=R.zodNode(${e.constant(node)},v);if(v===F)return F;return v;`,
  // Short-circuited values still run the wrapper's own checks, as zod runs every schema's checks after its parse.
  optional: (node, e) => optional(node.inner!, "in")
    ? `const r=${e.fn(node.inner!)}(v);if(r===F){if(v!==undefined)return F;}else v=r;${after(node, e)}`
    : `if(v===undefined){${after(node, e)}}${e.inner(node, node.inner!)}`,
  nullable: (node, e) => `if(v===null){${after(node, e)}}${e.inner(node, node.inner!)}`,
  nonoptional: (node, e) => `const r=${e.fn(node.inner!)}(v);if(r===F||r===undefined)return F;v=r;${after(node, e)}`,
  default: (node, e) => `if(v===undefined){v=R.defaultValue(${e.constant(node.defaultValue)});${after(node, e)}}${e.inner(node, node.inner!)}`,
  prefault: (node, e) => `if(v===undefined)v=R.defaultValue(${e.constant(node.defaultValue)});${e.inner(node, node.inner!)}`,
  catch: (node, e) => `const r=${e.fn(node.inner!)}(v);if(r===F)return R.catchValue(${e.constant(node)},v);v=r;${after(node, e)}`,
  readonly: (node, e) => `const r=${e.fn(node.inner!)}(v);if(r===F)return F;return Object.freeze(r);`,
  array: (node, e) => `if(!Array.isArray(v))return F;const o=new Array(v.length);for(let i=0;i<v.length;i++){const x=${e.fn(node.element!)}(v[i]);`
    + `if(x===F)return F;o[i]=x;}v=o;${after(node, e)}`,
  tuple: (node, e) => `if(!Array.isArray(v)||v.length!==${node.items!.length})return F;const o=[];`
    + `${node.items!.map((item, index) => `{const x=${e.fn(item)}(v[${index}]);if(x===F)return F;o.push(x);}`).join("")}v=o;${after(node, e)}`,
  object: objectBody,
  union: unionBody,
  discriminatedUnion(node, e) {
    const table = discriminatorTable(node);
    // Options whose discriminator is not a plain literal are tried in order; only the matching one can succeed.
    if (!table) return unionBody(node, e);
    const lookup = e.constant(new Map([...table].map(([value, option]) => [value, e.fn(option)])));
    const options = [...new Set([...table.values()].map(option => e.fn(option)))];
    return `if(!R.isPlainObject(v))return F;const f=${lookup}.get(v[${json(node.discriminator)}]);if(f===undefined)return F;`
      + `const r=({${options.join(",")}})[f](v);if(r===F)return F;v=r;${after(node, e)}`;
  },
  record: recordBody,
  lazy: (node, e) => `return R.lazy(${e.constant(node)},v);`,
  custom: (node, e) => `return R.custom(${e.constant(node.fn)},v);`,
  transform: (node, e) => `return R.transform(${e.constant(node.fn)},v);`,
  pipe: (node, e) => `const a=${e.fn(node.in!)}(v);if(a===F)return F;const b=${e.fn(node.out!)}(a);if(b===F)return F;v=b;${after(node, e)}`,
};

let evalAllowed: boolean | undefined;
function canEval() {
  if (evalAllowed !== undefined) return evalAllowed;
  try {
    // dxlint-ignore es-no-new-func es-no-implied-eval:function -- probes whether schema compilation may generate code
    evalAllowed = (new Function("return true") as () => unknown)() === true;
  } catch {
    evalAllowed = false;
  }
  return evalAllowed;
}

const compiledRoots = new WeakMap<SchemaNode, CompiledSchema>();

function generate(root: SchemaNode): CompiledSchema {
  const functions: string[] = [];
  const constants: unknown[] = [];
  const names = new Map<SchemaNode, string>();
  const emitter: Emitter = {
    fn(node) {
      const known = names.get(node);
      if (known) return known;
      const name = `n${names.size}`;
      names.set(node, name);
      functions.push(`function ${name}(v){${KINDS[node.kind](node, emitter)}}`);
      return name;
    },
    constant(value) {
      constants.push(value);
      return `C[${constants.length - 1}]`;
    },
    checks(node) {
      return (node.checks ?? []).map(check => CHECKS[check.kind](check, node, emitter)).join("");
    },
    inner(node, child) {
      return `const r=${emitter.fn(child)}(v);if(r===F)return F;v=r;${after(node, emitter)}`;
    },
  };
  const rootName = emitter.fn(root);
  // dxlint-ignore es-no-new-func es-no-implied-eval:function -- compiles validators; canEval() falls back to the interpreter
  const factory = new Function("R", "F", "C", `${functions.join("\n")}\nreturn ${rootName};`) as (r: Runtime, f: typeof SCHEMA_FAIL, c: unknown[]) => CompiledSchema;
  return factory(runtime, SCHEMA_FAIL, constants);
}

export function compileSchema(node: SchemaNode): CompiledSchema {
  let fn = compiledRoots.get(node);
  if (!fn) {
    fn = canEval() ? generate(node) : (input) => runtime.zodNode(node, input);
    compiledRoots.set(node, fn);
  }
  return fn;
}
