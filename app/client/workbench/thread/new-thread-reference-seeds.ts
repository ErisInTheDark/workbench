/*
 * Exports:
 * - NewThreadSeed: what a new-thread composer should take in: references to attach and prompt blocks to chain onto its text.
 * - seedNewThread: leave a seed for a project's new-thread composer; seeds left before it takes them merge in order.
 * - takeNewThreadSeed: claim and clear a project's pending seed, once.
 * - subscribeNewThreadSeeds: hear about new seeds, so a composer already open takes later drops too.
 *
 * The seed only bridges one navigation or drop; the composer then owns its content through its normal draft path.
 */
import type { PresentationDraftReference } from "workbench-shared/state/workbench-presentation-state";

export interface NewThreadSeed {
  references: readonly PresentationDraftReference[];
  /** Chained onto the prompt with `appendPromptBlock`, in order. */
  promptBlocks: readonly string[];
}

const seeds = new Map<string, NewThreadSeed>();
const listeners = new Set<() => void>();

export function seedNewThread(projectId: string, seed: Partial<NewThreadSeed>) {
  const current = seeds.get(projectId);
  seeds.set(projectId, {
    references: [...current?.references ?? [], ...seed.references ?? []],
    promptBlocks: [...current?.promptBlocks ?? [], ...seed.promptBlocks ?? []],
  });
  for (const listener of [...listeners]) listener();
}

export function takeNewThreadSeed(projectId: string) {
  const seed = seeds.get(projectId) ?? null;
  seeds.delete(projectId);
  return seed;
}

export function subscribeNewThreadSeeds(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
