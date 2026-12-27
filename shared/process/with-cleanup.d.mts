/*
 * Exports:
 * - withCleanup: run work, then always its cleanup (told whether the work failed); a cleanup failure surfaces, but never hides the work's own failure.
 */

export function withCleanup<T>(work: () => Promise<T>, cleanup: (failed: boolean) => Promise<void>, message: string): Promise<T>;
