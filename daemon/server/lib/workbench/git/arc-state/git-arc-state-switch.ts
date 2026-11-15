/*
 * Exports:
 * - setGitArcStateEnabled: opt this generation into (or out of) Git arc state-tree storage; tests use it to keep legacy
 *   fixtures legacy.
 * - gitArcStateEnabled: whether this generation converts repositories and reads arc state from the state tree; on unless
 *   chosen otherwise, WORKBENCH_GIT_ARC_STATE=0, or inside withLegacyGitArcStorage.
 * - withLegacyGitArcStorage: run an operation against legacy storage whatever the generation's mode, for the conversions
 *   that read legacy storage and delete it.
 * Per module generation on purpose: a reload's new generation runs on the state tree while operations the old one admitted
 * finish in the mode they started in, and never flip mid-operation. Converted repositories keep a legacy registry tombstone
 * that legacy readers refuse, so an old generation's late operation fails closed instead of writing legacy storage.
 */
import { AsyncLocalStorage } from "node:async_hooks";

let chosen: boolean | null = null;
const legacyScope = new AsyncLocalStorage<true>();

export function setGitArcStateEnabled(enabled: boolean) {
  chosen = enabled;
}

export function gitArcStateEnabled() {
  if (legacyScope.getStore()) return false;
  return chosen ?? process.env.WORKBENCH_GIT_ARC_STATE !== "0";
}

export async function withLegacyGitArcStorage<TValue>(operation: () => Promise<TValue>) {
  return await legacyScope.run(true, operation);
}
