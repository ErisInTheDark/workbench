/*
 * Exports:
 * - ProcessCacheUsage: one process-wide cache's held bytes against its budget.
 * - registerProcessCache: name a process-wide cache so memory samples can report what it holds.
 * - readProcessCaches: every registered cache's usage, largest budget first.
 */

export interface ProcessCacheUsage {
  name: string;
  bytes: number;
  budget: number;
}

interface LedgerEntry {
  budget: number;
  readBytes(): number;
}

const LEDGER_KEY = Symbol.for("workbench.processCacheLedger.v1");

function ledger() {
  let entries = Reflect.get(globalThis, LEDGER_KEY) as Map<string, LedgerEntry> | undefined;
  if (!entries) {
    entries = new Map();
    Reflect.set(globalThis, LEDGER_KEY, entries);
  }
  return entries;
}

/** Each reload generation registers again under the same name, replacing the previous generation's reader. */
export function registerProcessCache(name: string, budget: number, readBytes: () => number) {
  ledger().set(name, { budget, readBytes });
}

export function readProcessCaches(): ProcessCacheUsage[] {
  return [...ledger()].map(([name, entry]) => ({ name, bytes: entry.readBytes(), budget: entry.budget }))
    .sort((left, right) => right.budget - left.budget);
}
