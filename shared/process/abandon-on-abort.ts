/*
 * Exports:
 * - abandonOnAbort: settle as `work` does, or reject with the signal's reason once it aborts, always observing `work`.
 */

/** `work` is observed before the abort check, so failing after its caller left can never become an unhandled rejection. */
export function abandonOnAbort<TValue>(work: Promise<TValue>, signal?: AbortSignal): Promise<TValue> {
  if (!signal) return work;
  return new Promise<TValue>((resolve, reject) => {
    const abandon = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abandon));
    if (signal.aborted) abandon();
    else signal.addEventListener("abort", abandon, { once: true });
  });
}
