/*
 * captureUnhandledRejections: collect process unhandled rejections raised within one test; `settled()` flushes pending
 *   rejection checks and returns what was collected.
 */
import type { TestContext } from "node:test";

export function captureUnhandledRejections(context: TestContext) {
  const reasons: unknown[] = [];
  const collect = (reason: unknown) => { reasons.push(reason); };
  process.on("unhandledRejection", collect);
  context.after(() => { process.off("unhandledRejection", collect); });
  return {
    async settled() {
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      return reasons;
    },
  };
}
