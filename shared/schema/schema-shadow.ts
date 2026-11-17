/*
 * Exports:
 * - shadowAccepted: with WORKBENCH_SCHEMA_SHADOW=1, check a compiled acceptance against real zod; throw on any difference.
 * - compiledRejectionAccepted: real zod accepted what the compiled check rejected; throws under shadow mode.
 */
import type SchemaNode from "./SchemaNode.ts";
import { toZod } from "./schema-zod.ts";

const enabled = typeof process !== "undefined" && process.env?.WORKBENCH_SCHEMA_SHADOW === "1";

/** The first path where two outputs differ structurally, own key order included (persisted and sent JSON keeps it); null when equal. */
function difference(left: unknown, right: unknown, path: string): string | null {
  if (Object.is(left, right)) return null;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return `${path || "value"} (${preview(left)} vs ${preview(right)})`;
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right) || Array.isArray(left) !== Array.isArray(right)) return `${path || "value"} type`;
  if (left instanceof Date) return left.getTime() === (right as Date).getTime() ? null : `${path || "value"} date`;
  if (Object.isFrozen(left) !== Object.isFrozen(right)) return `${path || "value"} frozen`;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.join() !== rightKeys.join()) return `${path || "value"} keys [${leftKeys.join()}] vs [${rightKeys.join()}]`;
  for (const key of leftKeys) {
    const found = difference((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], `${path}.${key}`);
    if (found) return found;
  }
  return null;
}

const preview = (value: unknown) => JSON.stringify(value)?.slice(0, 500);

function disagreement(node: SchemaNode, input: unknown, detail: string) {
  return new Error(`Compiled ${node.kind} schema disagrees with zod: ${detail}\ninput: ${preview(input)}`);
}

export function shadowAccepted(node: SchemaNode, input: unknown, data: unknown) {
  if (!enabled) return;
  const expected = toZod(node).safeParse(input);
  if (!expected.success) throw disagreement(node, input, "compiled accepted, zod rejected.");
  const found = difference(data, expected.data, "");
  if (found) throw disagreement(node, input, `outputs differ at ${found}.`);
}

export function compiledRejectionAccepted(node: SchemaNode, input: unknown) {
  if (enabled) throw disagreement(node, input, "compiled rejected, zod accepted.");
}
