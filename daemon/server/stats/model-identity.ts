/*
 * Exports:
 * - modelIdentity: one model's id whichever source serves it and however that source decorates it.
 */

const CONTEXT_TAG = /\[[^\]]*\]$/u;
const AT_SNAPSHOT = /@[^@]*$/u;
const SNAPSHOT = /-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{4}|latest)$/u;

/** Sources add namespaces, casing, context tags and snapshot suffixes; none of them change which model ran. */
export function modelIdentity(model: string) {
  const name = model.trim().toLowerCase();
  return name.slice(name.lastIndexOf("/") + 1).replace(CONTEXT_TAG, "").replace(AT_SNAPSHOT, "").replace(SNAPSHOT, "");
}
