/*
 * Exports:
 * - withCleanup: run work, then always its cleanup (told whether the work failed); a cleanup failure surfaces, but never hides the work's own failure.
 */

export async function withCleanup(work, cleanup, message) {
  let result;
  try {
    result = await work();
  } catch (failure) {
    const cleaned = await cleanup(true).then(() => null, cleanupFailure => ({ cleanupFailure }));
    if (cleaned) throw new AggregateError([failure, cleaned.cleanupFailure], message, { cause: failure });
    throw failure;
  }
  await cleanup(false);
  return result;
}
