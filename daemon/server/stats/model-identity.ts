/*
 * Exports:
 * - modelIdentity: one model's id whichever source serves it, however that source decorates it, and whichever of its
 *   declared variants ran.
 * - modelVariant: the variant id that ran when the id's provider declares it a variant of another model, else null.
 */
import { MODEL_VARIANTS } from "./model-variants.ts";

const CONTEXT_TAG = /\[[^\]]*\]$/u;
const AT_SNAPSHOT = /@[^@]*$/u;
const SNAPSHOT = /-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{4}|latest)$/u;

function parse(model: string) {
  const name = model.trim().toLowerCase();
  const slash = name.indexOf("/");
  const id = name.slice(name.lastIndexOf("/") + 1).replace(CONTEXT_TAG, "").replace(AT_SNAPSHOT, "").replace(SNAPSHOT, "");
  return { id, base: slash > 0 ? MODEL_VARIANTS[name.slice(0, slash)]?.[id] : undefined };
}

/** Sources add namespaces, casing, context tags and snapshot suffixes; none of them change which model ran. */
export function modelIdentity(model: string) {
  const { id, base } = parse(model);
  return base ?? id;
}

export function modelVariant(model: string): string | null {
  const { id, base } = parse(model);
  return base ? id : null;
}
