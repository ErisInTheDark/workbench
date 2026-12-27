/*
 * Exports:
 * - ObservationDeltaSchema/ObservationDelta: nested field and keyed-collection changes between two revisions of one value.
 * - ObservationShape/ObservationShapeNode: declare an observation's validated fields, nested objects, records and keyed collections.
 * - observationShape: helpers that build shape nodes (`object`, `record`, `keyed`).
 * - diffObservationValue: smallest structured delta from one value to the next; null when nothing changed.
 * - ObservationWire/HeldObservation/ObservationConformance: a received value's exact wire form, its conformed view, and what reading it repaired or discarded.
 * - observationWire: the wire value of a received observation its conformance accepted.
 * - applyObservationDelta: apply a delta to the wire value and re-read the view along touched paths; throws only when it does not fit.
 * - applyObservationWire: apply a delta to a wire value alone.
 * - describeObservationDelta: bounded log summary naming collections, keys and changed fields, never values.
 * - observationDeltaSubjects: the thread/project ids a delta is about and its changed field names, for subject-grouped logs.
 * - measureObservationDelta: count changed items so senders can name oversized updates.
 */
import { z } from "workbench-shared/schema";
import { areDeeplyEqual } from "../deep-equality";
import { conformToZodSchema } from "../zod-schema-conformer";

type Fields = Record<string, unknown>;
type JsonValue = z.infer<ReturnType<typeof z.json>>;

/** Field-level changes for one object; nested objects, records and keyed collections recurse. */
export type ObservationDelta = {
  set?: Record<string, JsonValue> | undefined;
  unset?: string[] | undefined;
  objects?: Record<string, ObservationDelta> | undefined;
  collections?: Record<string, KeyedDelta> | undefined;
};
type KeyedDelta = {
  add?: Array<{ key: string; item?: JsonValue }> | undefined;
  update?: Array<{ key: string; delta: ObservationDelta }> | undefined;
  remove?: string[] | undefined;
  /** Applied after add/update/remove, left to right: place `key` directly after `after` (null = first). */
  move?: Array<{ key: string; after?: string | null }> | undefined;
};

const key = z.string().min(1).max(1_024);
export const ObservationDeltaSchema: z.ZodType<ObservationDelta> = z.lazy(() => z.object({
  set: z.record(z.string().min(1).max(256), z.json()).optional(),
  unset: z.array(z.string().min(1).max(256)).optional(),
  objects: z.record(z.string().min(1).max(256), ObservationDeltaSchema).optional(),
  collections: z.record(z.string().min(1).max(256), KeyedDeltaSchema).optional(),
}).strict());
const KeyedDeltaSchema: z.ZodType<KeyedDelta> = z.lazy(() => z.object({
  add: z.array(z.object({ key, item: z.json() }).strict()).optional(),
  update: z.array(z.object({ key, delta: ObservationDeltaSchema }).strict()).optional(),
  remove: z.array(key).optional(),
  move: z.array(z.object({ key, after: key.nullable() }).strict()).optional(),
}).strict());

/**
 * Describes how a value decomposes. Fields not named in `fields` are compared whole.
 * `schema` validates individually set fields (it must be a plain object schema).
 */
export type ObservationShape = {
  schema?: z.ZodObject<Record<string, z.ZodType>>;
  /** Validates the whole object after a delta applies, for schemas that are not plain objects (e.g. transforms). */
  validate?: z.ZodType;
  fields?: Record<string, ObservationShapeNode>;
  /**
   * Bookkeeping fields (e.g. revision counters) that change without observable effect: they ride along
   * only when another field of the same object changed, so a counter bump alone publishes nothing.
   */
  incidental?: readonly string[];
  /**
   * Heavy optional fields of a keyed item: an item update that leaves one untouched keeps its previous reading by
   * identity instead of conforming it again with the rest of the item.
   */
  retained?: readonly string[];
};
export type ObservationShapeNode =
  | { kind: "object"; shape: ObservationShape }
  | { kind: "record"; value: z.ZodType; shape?: ObservationShape }
  | { kind: "keyed"; key: (item: never) => string; item: z.ZodType; shape?: ObservationShape };

export const observationShape = {
  object: (shape: ObservationShape): ObservationShapeNode => ({ kind: "object", shape }),
  /** `shape` decomposes each record value (e.g. keyed lists inside it); values are still validated whole. */
  record: (value: z.ZodType, shape?: ObservationShape): ObservationShapeNode => ({ kind: "record", value, shape }),
  keyed: <Item>(itemKey: (item: Item) => string, item: z.ZodType, shape?: ObservationShape): ObservationShapeNode => ({
    kind: "keyed", key: itemKey, item, shape,
  }),
};

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const present = (record: Fields, field: string) => record[field] !== undefined;
const empty = (delta: ObservationDelta) => !delta.set && !delta.unset && !delta.objects && !delta.collections;
const json = (value: unknown) => value as JsonValue;

export function diffObservationValue(previous: object, next: object, shape: ObservationShape = {}): ObservationDelta | null {
  if (previous === next) return null;
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  const delta = diffFields(previous as Fields, next as Fields, shape);
  return empty(delta) ? null : delta;
}

/** A record's value shape applies to each of its keys, so it is named once as `everyField` instead of per key. */
type FieldShape = ObservationShape & { everyField?: ObservationShapeNode };

function fieldNode(shape: FieldShape, field: string) {
  return shape.fields?.[field] ?? shape.everyField;
}

function diffFields(previous: Fields, next: Fields, shape: FieldShape): ObservationDelta {
  const incidental = new Set(shape.incidental ?? []);
  const delta = diffSelectedFields(previous, next, shape, field => !incidental.has(field));
  if (!incidental.size || empty(delta)) return delta;
  const extra = diffSelectedFields(previous, next, shape, field => incidental.has(field));
  return {
    ...delta,
    ...(extra.set || delta.set ? { set: { ...delta.set, ...extra.set } } : {}),
    ...(extra.unset || delta.unset ? { unset: [...delta.unset ?? [], ...extra.unset ?? []] } : {}),
  };
}

function diffSelectedFields(previous: Fields, next: Fields, shape: FieldShape, include: (field: string) => boolean): ObservationDelta {
  const delta: ObservationDelta = {};
  for (const field of Object.keys(previous)) {
    if (include(field) && present(previous, field) && !present(next, field)) (delta.unset ??= []).push(field);
  }
  for (const field of Object.keys(next)) {
    if (!include(field) || !present(next, field)) continue;
    const before = previous[field];
    const after = next[field];
    if (before === after) continue;
    const node = fieldNode(shape, field);
    if (node && isFields(before) && isFields(after) && (node.kind === "object" || node.kind === "record")) {
      const nested = node.kind === "object" ? diffFields(before, after, node.shape) : diffFields(before, after, recordShape(node));
      if (!empty(nested)) (delta.objects ??= {})[field] = nested;
      continue;
    }
    if (node?.kind === "keyed" && Array.isArray(before) && Array.isArray(after)) {
      const keyed = diffKeyed(before, after, node);
      // Duplicate keys cannot be patched by key; such a list is replaced whole rather than failing the publish.
      if (keyed === "replace") (delta.set ??= {})[field] = json(after);
      else if (keyed) (delta.collections ??= {})[field] = keyed;
      continue;
    }
    if (!areDeeplyEqual(before, after)) (delta.set ??= {})[field] = json(after);
  }
  return delta;
}

/** Every record key decomposes with the record's value shape; built once per node, since diffs run on every publish. */
const recordShapes = new WeakMap<ObservationShapeNode, FieldShape>();
function recordShape(node: Extract<ObservationShapeNode, { kind: "record" }>): FieldShape {
  let shape = recordShapes.get(node);
  if (!shape) {
    shape = node.shape ? { everyField: { kind: "object", shape: node.shape } } : {};
    recordShapes.set(node, shape);
  }
  return shape;
}

function diffKeyed(previous: readonly unknown[], next: readonly unknown[], node: Extract<ObservationShapeNode, { kind: "keyed" }>): KeyedDelta | null | "replace" {
  const keyOf = node.key as (item: unknown) => string;
  const before = new Map(previous.map(item => [keyOf(item), item]));
  const nextKeys = next.map(keyOf);
  if (new Set(nextKeys).size !== nextKeys.length || before.size !== previous.length) return "replace";
  const delta: KeyedDelta = {};
  const nextSet = new Set(nextKeys);
  for (const itemKey of before.keys()) if (!nextSet.has(itemKey)) (delta.remove ??= []).push(itemKey);
  for (const [index, item] of next.entries()) {
    const itemKey = nextKeys[index];
    const prior = before.get(itemKey);
    if (prior === undefined) { (delta.add ??= []).push({ key: itemKey, item: json(item) }); continue; }
    if (prior === item) continue;
    if (!isFields(prior) || !isFields(item)) {
      if (!areDeeplyEqual(prior, item)) {
        (delta.remove ??= []).push(itemKey);
        (delta.add ??= []).push({ key: itemKey, item: json(item) });
      }
      continue;
    }
    const itemDelta = diffFields(prior, item, node.shape ?? {});
    if (!empty(itemDelta)) (delta.update ??= []).push({ key: itemKey, delta: itemDelta });
  }
  const move = orderMoves(
    [...previous.map(keyOf).filter(itemKey => nextSet.has(itemKey) && !delta.add?.some(added => added.key === itemKey)),
      ...(delta.add ?? []).map(added => added.key)],
    nextKeys,
  );
  if (move.length) delta.move = move;
  return delta.add || delta.update || delta.remove || delta.move ? delta : null;
}

/** Minimal moves turning `base` into `target` (same key set): keep the longest increasing run in place. */
function orderMoves(base: readonly string[], target: readonly string[]) {
  const position = new Map(base.map((itemKey, index) => [itemKey, index]));
  const sequence = target.map(itemKey => position.get(itemKey)!);
  const tails: number[] = [];
  const tailIndex: number[] = [];
  const parent = new Array<number>(sequence.length).fill(-1);
  for (const [index, value] of sequence.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (tails[middle] < value) low = middle + 1;
      else high = middle;
    }
    tails[low] = value;
    tailIndex[low] = index;
    parent[index] = low > 0 ? tailIndex[low - 1] : -1;
  }
  const stable = new Set<number>();
  for (let index = tailIndex[tails.length - 1] ?? -1; index >= 0; index = parent[index]!) stable.add(index);
  return target.flatMap((itemKey, index) => stable.has(index) ? [] : [{ key: itemKey, after: target[index - 1] ?? null }]);
}

/** Exactly what the sender holds: deltas apply structurally onto it, so it cannot drift from what the sender diffed. */
export type ObservationWire = { readonly [field: string]: unknown };
/** A received observation: its exact wire value, and the conformed view readers use. */
export type HeldObservation<View> = { wire: ObservationWire; view: View };
export type ObservationConformance = { repairedPaths: PropertyKey[][]; discardedPaths: PropertyKey[][] };
type KeyedNode = Extract<ObservationShapeNode, { kind: "keyed" }>;

/** The wire value of a received observation its conformance already accepted. */
export function observationWire(value: unknown): ObservationWire {
  if (!isFields(value)) throw new Error("An observation's wire value must be an object.");
  return value;
}

/**
 * Applies `delta` to the wire value, then re-reads the view only along the paths it touched: a field, item or record
 * value that no longer conforms is reported and left out (an item) or kept at its last reading (a field), while the
 * wire keeps it, so a later valid change reads it again. Throws only when the delta does not fit the wire value.
 */
export function applyObservationDelta<View extends object>(held: HeldObservation<View>, delta: ObservationDelta,
  shape: ObservationShape = {}, onConform?: (report: ObservationConformance) => void): HeldObservation<View> {
  const wire = applyObservationWire(held.wire, delta, shape);
  const report: ObservationConformance = { repairedPaths: [], discardedPaths: [] };
  const view = deriveFields(held.view, wire, delta, shape, "value", report) as View;
  if (report.repairedPaths.length || report.discardedPaths.length) onConform?.(report);
  return { wire, view };
}

/** Applies `delta` to a wire value alone, for holders that read the whole result themselves. */
export function applyObservationWire(wire: ObservationWire, delta: ObservationDelta, shape: ObservationShape = {}): ObservationWire {
  return applyWireFields(wire, delta, shape, "value");
}

function applyWireFields(target: Fields, delta: ObservationDelta, shape: FieldShape, path: string): Fields {
  const next: Fields = { ...target };
  for (const field of delta.unset ?? []) delete next[field];
  for (const [field, value] of Object.entries(delta.set ?? {})) next[field] = value;
  for (const [field, nested] of Object.entries(delta.objects ?? {})) {
    const node = fieldNode(shape, field);
    const current = next[field];
    if (node?.kind === "keyed" || !isFields(current)) throw new Error(`Observation delta patches missing object ${path}.${field}.`);
    // A field this reader does not decompose still patches field by field.
    const nestedShape = node?.kind === "object" ? node.shape : node?.kind === "record" ? recordShape(node) : {};
    next[field] = applyWireFields(current, nested, nestedShape, `${path}.${field}`);
  }
  for (const [field, keyed] of Object.entries(delta.collections ?? {})) {
    const node = fieldNode(shape, field);
    const current = next[field];
    if (node?.kind !== "keyed" || !Array.isArray(current)) throw new Error(`Observation delta patches unknown collection ${path}.${field}.`);
    next[field] = applyWireKeyed(current, keyed, node, `${path}.${field}`);
  }
  return next;
}

/**
 * Older servers key thread items as `<provider>:<thread id>`; current keys read `thread:<id>` or the bare id.
 * Drop once no server predates thread-keyed identity.
 */
const LEGACY_PROVIDER_THREAD_KEY = /(^|\/)[a-z][a-z0-9-]*:(?=[0-9a-f]{8}-[0-9a-f]{4}-)/u;
function legacyKeyCandidates(itemKey: string) {
  if (!LEGACY_PROVIDER_THREAD_KEY.test(itemKey)) return [];
  return [itemKey.replace(LEGACY_PROVIDER_THREAD_KEY, "$1thread:"), itemKey.replace(LEGACY_PROVIDER_THREAD_KEY, "$1")];
}

function keyResolver(items: ReadonlyMap<string, unknown>) {
  return (itemKey: string) => items.has(itemKey) ? itemKey
    : legacyKeyCandidates(itemKey).find(candidate => items.has(candidate)) ?? itemKey;
}

/** A wire item's key as this reader names it; an item whose key fields drifted is named by its conformed reading. */
function wireKey(node: KeyedNode, item: unknown): string | null {
  const keyOf = node.key as (item: unknown) => string;
  try {
    return keyOf(item);
  } catch {
    const parsed = conformToZodSchema(node.item, item);
    return parsed.success ? keyOf(parsed.data) : null;
  }
}

/** Unreadable items keep their place under a key no delta can name. */
const unkeyed = (index: number) => `\u0000${index}`;

function keyWireItems(node: KeyedNode, items: readonly unknown[]): Array<[string, unknown]> {
  return items.map((item, index) => [wireKey(node, item) ?? unkeyed(index), item]);
}

function applyWireKeyed(items: readonly unknown[], delta: KeyedDelta, node: KeyedNode, path: string) {
  const keyed = keyWireItems(node, items);
  const byKey = new Map(keyed);
  const known = keyResolver(byKey);
  const removed = new Set((delta.remove ?? []).map(known));
  for (const itemKey of removed) if (!byKey.delete(itemKey)) throw new Error(`Observation delta removes missing ${path} item.`);
  for (const { key: sentKey, delta: itemDelta } of delta.update ?? []) {
    const itemKey = known(sentKey);
    const current = byKey.get(itemKey);
    if (!isFields(current)) throw new Error(`Observation delta updates missing ${path} item.`);
    byKey.set(itemKey, applyWireFields(current, itemDelta, node.shape ?? {}, path));
  }
  const added: string[] = [];
  for (const { key: sentKey, item } of delta.add ?? []) {
    const itemKey = wireKey(node, item) ?? sentKey;
    if (itemKey !== sentKey && !legacyKeyCandidates(sentKey).includes(itemKey)) {
      throw new Error(`Observation delta added a ${path} item under the wrong key.`);
    }
    if (byKey.has(itemKey)) throw new Error(`Observation delta adds a duplicate ${path} item.`);
    byKey.set(itemKey, item);
    added.push(itemKey);
  }
  const sequence = [...keyed.map(([itemKey]) => itemKey).filter(itemKey => byKey.has(itemKey) && !added.includes(itemKey)), ...added];
  for (const { key: sentKey, after: sentAfter = null } of delta.move ?? []) {
    const itemKey = known(sentKey);
    const after = sentAfter === null ? null : known(sentAfter);
    const from = sequence.indexOf(itemKey);
    if (from < 0 || (after !== null && !byKey.has(after))) throw new Error(`Observation delta moves a missing ${path} item.`);
    sequence.splice(from, 1);
    sequence.splice(after === null ? 0 : sequence.indexOf(after) + 1, 0, itemKey);
  }
  return sequence.map(itemKey => byKey.get(itemKey));
}

function conformNode(schema: z.ZodType, value: unknown, path: string, report: ObservationConformance): { value: unknown } | null {
  const parsed = conformToZodSchema(schema, value);
  report.repairedPaths.push(...parsed.repairedPaths.map(repair => [path, ...repair]));
  if (!parsed.success) {
    report.discardedPaths.push([path]);
    return null;
  }
  report.discardedPaths.push(...parsed.discardedPaths.map(discard => [path, ...discard]));
  return { value: parsed.data };
}

/** The view of one object after `delta`: untouched fields keep their identity, touched ones are read from `wire`. */
function deriveFields(view: unknown, wire: Fields, delta: ObservationDelta, shape: FieldShape, path: string,
  report: ObservationConformance): unknown {
  if (shape.validate) return conformNode(shape.validate, wire, path, report)?.value ?? view;
  if (!isFields(view)) return shape.schema ? conformNode(shape.schema, wire, path, report)?.value : wire;
  const next: Fields = { ...view };
  for (const field of delta.unset ?? []) delete next[field];
  const touched = new Set([...Object.keys(delta.set ?? {}), ...Object.keys(delta.objects ?? {}), ...Object.keys(delta.collections ?? {})]);
  for (const field of touched) {
    const read = deriveField(next[field], wire[field], field, delta, shape, `${path}.${field}`, report);
    if (read === undefined) delete next[field];
    else next[field] = read;
  }
  return next;
}

function deriveField(previous: unknown, wire: unknown, field: string, delta: ObservationDelta, shape: FieldShape, path: string,
  report: ObservationConformance): unknown {
  if (wire === undefined) return undefined;
  const node = fieldNode(shape, field);
  const nested = delta.objects?.[field];
  const keyed = delta.collections?.[field];
  if (node?.kind === "keyed" && keyed && Array.isArray(wire)) return deriveKeyed(previous, wire, keyed, node, path, report);
  if (node?.kind === "record" && isFields(wire)) return deriveRecord(previous, wire, nested, node, path, report);
  if (node?.kind === "object" && nested && isFields(wire)) return deriveFields(previous, wire, nested, node.shape, path, report);
  // Set whole, or patched inside a value this reader does not decompose: the object's schema reads the field whole.
  if (!shape.schema) return wire;
  const fieldSchema = shape.schema.shape[field];
  if (!fieldSchema) {
    report.repairedPaths.push([path]);
    return undefined;
  }
  const read = conformNode(fieldSchema, wire, path, report);
  return read ? read.value : previous;
}

function deriveRecord(previous: unknown, wire: Fields, delta: ObservationDelta | undefined,
  node: Extract<ObservationShapeNode, { kind: "record" }>, path: string, report: ObservationConformance): Fields {
  const read = (recordKey: string) => conformNode(node.value, wire[recordKey], `${path}.${recordKey}`, report);
  if (!delta || !isFields(previous)) {
    return Object.fromEntries(Object.keys(wire).flatMap(recordKey => {
      const value = read(recordKey);
      return value ? [[recordKey, value.value]] : [];
    }));
  }
  const next: Fields = { ...previous };
  for (const recordKey of delta.unset ?? []) delete next[recordKey];
  for (const recordKey of [...Object.keys(delta.set ?? {}), ...Object.keys(delta.objects ?? {})]) {
    const value = read(recordKey);
    if (value) next[recordKey] = value.value;
  }
  return next;
}

const touches = (delta: ObservationDelta, field: string) => (delta.set !== undefined && field in delta.set)
  || Boolean(delta.unset?.includes(field) || delta.objects?.[field] || delta.collections?.[field]);

/** Reads one wire item; retained fields its delta left alone keep their previous reading instead of being re-read. */
function readItem(node: KeyedNode, item: unknown, previous: unknown, delta: ObservationDelta | null, path: string,
  report: ObservationConformance): unknown {
  if (item === undefined) return undefined;
  const kept = delta && isFields(previous) && isFields(item)
    ? (node.shape?.retained ?? []).filter(field => previous[field] !== undefined && !touches(delta, field)) : [];
  const input = kept.length && isFields(item) ? Object.fromEntries(Object.entries(item).filter(([field]) => !kept.includes(field))) : item;
  const read = conformNode(node.item, input, path, report);
  if (!read) return undefined;
  if (!kept.length || !isFields(read.value) || !isFields(previous)) return read.value;
  return { ...read.value, ...Object.fromEntries(kept.map(field => [field, previous[field]])) };
}

function deriveKeyed(previous: unknown, wire: readonly unknown[], delta: KeyedDelta, node: KeyedNode, path: string,
  report: ObservationConformance): unknown[] {
  if (!Array.isArray(previous)) {
    return wire.flatMap(item => {
      const read = readItem(node, item, undefined, null, path, report);
      return read === undefined ? [] : [read];
    });
  }
  const keyOf = node.key as (item: unknown) => string;
  const viewByKey = new Map(previous.map(item => [keyOf(item), item]));
  const viewKey = keyResolver(viewByKey);
  const keyed = keyWireItems(node, wire);
  const wireByKey = new Map(keyed);
  const wireKeyOf = keyResolver(wireByKey);
  const reads = new Map<string, unknown>();
  for (const { key: sentKey, delta: itemDelta } of delta.update ?? []) {
    const itemKey = wireKeyOf(sentKey);
    reads.set(itemKey, readItem(node, wireByKey.get(itemKey), viewByKey.get(viewKey(itemKey)), itemDelta, path, report));
  }
  for (const { key: sentKey, item } of delta.add ?? []) reads.set(wireKeyOf(sentKey), readItem(node, item, undefined, null, path, report));
  return keyed.flatMap(([itemKey]) => {
    const read = reads.has(itemKey) ? reads.get(itemKey) : viewByKey.get(viewKey(itemKey));
    return read === undefined ? [] : [read];
  });
}

const shortKey = (value: string) => {
  const tail = value.slice(value.lastIndexOf(":") + 1);
  return tail.slice(tail.lastIndexOf("/") + 1).slice(0, 8);
};

/**
 * One bounded line: `phase rows +1 ~2 -0 [89d36db6: activityAt,lifecycle] [c6c7f1bd: title] [+0a1b2c3d]`.
 * Names at most three keys per collection; reads only keys and field names, never values.
 */
export function describeObservationDelta(delta: ObservationDelta, limit = 3): string {
  const parts: string[] = [];
  const fields = [...Object.keys(delta.set ?? {}), ...(delta.unset ?? []).map(field => `-${field}`)];
  if (fields.length) parts.push(`${fields.slice(0, 8).join(",")}${fields.length > 8 ? ",..." : ""}`);
  for (const [field, nested] of Object.entries(delta.objects ?? {})) {
    const inner = describeObservationDelta(nested, limit);
    if (inner) parts.push(`${field}{${inner}}`);
  }
  for (const [field, keyed] of Object.entries(delta.collections ?? {})) {
    const counts = `${field} +${keyed.add?.length ?? 0} ~${keyed.update?.length ?? 0} -${keyed.remove?.length ?? 0}`
      + (keyed.move?.length ? ` moved ${keyed.move.length}` : "");
    const named = [
      ...(keyed.update ?? []).map(update => {
        const inner = describeObservationDelta(update.delta, limit);
        return `${shortKey(update.key)}${inner ? `: ${inner}` : ""}`;
      }),
      ...(keyed.add ?? []).map(added => `+${shortKey(added.key)}`),
      ...(keyed.remove ?? []).map(removed => `-${shortKey(removed)}`),
    ];
    const listed = named.slice(0, limit).map(item => `[${item}]`).join(" ");
    parts.push([counts, listed, named.length > limit ? `+${named.length - limit} more` : ""].filter(Boolean).join(" "));
  }
  return parts.join(" ").slice(0, 400);
}

const SUBJECT_IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
// Structural containers whose fields belong to the item around them.
const SUBJECT_WRAPPERS = new Set(["data", "entry", "sidebar", "snapshot", "project", "summaries"]);

/**
 * What a delta is about, for logs that group traffic by subject: the deepest thread or project ids it touches
 * (8-char prefixes) and the field names changed under them. Reads only keys and field names, never values.
 */
export function observationDeltaSubjects(delta: ObservationDelta): { subjects: string[]; fields: string[] } {
  const subjects = new Set<string>();
  const fields = new Set<string>();
  collectSubjects(delta, subjects, fields);
  return { subjects: [...subjects].sort(), fields: [...fields] };
}

/** Returns whether `delta` touched a subject, so an enclosing subject stays out when a deeper one names the change. */
function collectSubjects(delta: ObservationDelta, subjects: Set<string>, fields: Set<string>): boolean {
  let found = false;
  // Composite keys (`daemon/project/thread:id`) name their most specific id last.
  const subject = (key: string) => [...key.matchAll(SUBJECT_IDS)].at(-1)?.[0].slice(0, 8) ?? null;
  const changedField = (field: string, operation: "set" | "removed") => {
    const id = subject(field);
    if (id) {
      subjects.add(id);
      fields.add(operation);
      found = true;
    } else if (operation === "removed") fields.add(`-${field}`);
    else if (field !== "revision") fields.add(field);
  };
  for (const field of Object.keys(delta.set ?? {})) changedField(field, "set");
  for (const field of delta.unset ?? []) changedField(field, "removed");
  for (const [name, nested] of Object.entries(delta.objects ?? {})) {
    const id = subject(name);
    if (id) {
      if (!collectSubjects(nested, subjects, fields)) subjects.add(id);
      found = true;
    } else if (SUBJECT_WRAPPERS.has(name)) {
      found = collectSubjects(nested, subjects, fields) || found;
    } else {
      // A named value (e.g. gitArc) logs as one field; only its subjects surface.
      found = collectSubjects(nested, subjects, new Set()) || found;
      fields.add(name);
    }
  }
  for (const [name, keyed] of Object.entries(delta.collections ?? {})) {
    let named = false;
    const touch = (key: string, field: string | null) => {
      const id = subject(key);
      if (!id) { named = true; return; }
      subjects.add(id);
      if (field) fields.add(field);
      found = true;
    };
    for (const { key, delta: nested } of keyed.update ?? []) {
      const id = subject(key);
      if (!id) { named = true; continue; }
      if (!collectSubjects(nested, subjects, fields)) subjects.add(id);
      found = true;
    }
    for (const { key } of keyed.add ?? []) touch(key, "added");
    for (const key of keyed.remove ?? []) touch(key, "removed");
    for (const { key } of keyed.move ?? []) touch(key, "order");
    if (named) fields.add(name);
  }
  return found;
}

/** Total keyed items touched, for naming oversized deltas. */
export function measureObservationDelta(delta: ObservationDelta): number {
  let count = Object.keys(delta.set ?? {}).length + (delta.unset?.length ?? 0);
  for (const nested of Object.values(delta.objects ?? {})) count += measureObservationDelta(nested);
  for (const keyed of Object.values(delta.collections ?? {})) {
    count += (keyed.add?.length ?? 0) + (keyed.remove?.length ?? 0) + (keyed.move?.length ?? 0);
    for (const update of keyed.update ?? []) count += 1 + measureObservationDelta(update.delta);
  }
  return count;
}
