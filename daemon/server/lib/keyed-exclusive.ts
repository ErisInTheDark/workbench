/*
 * Exports:
 * - default createKeyedExclusive: run async work one at a time per key, in arrival order, within this process.
 */

export default function createKeyedExclusive() {
  const tails = new Map<string, Promise<void>>();
  return async function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = tails.get(key) ?? Promise.resolve();
    let release = () => {};
    const tail = prior.then(() => new Promise<void>(resolve => { release = resolve; }));
    tails.set(key, tail);
    await prior;
    try {
      return await work();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}
