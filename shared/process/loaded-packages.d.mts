/*
 * Exports:
 * - packageDirectory: the installed package directory a loaded file belongs to, or null outside node_modules.
 * - loadedPackageDirectories: every package directory this process has loaded from, in any of its threads.
 * Evaluating the module starts recording, once per thread.
 */
export function packageDirectory(filename: string): string | null;
export function loadedPackageDirectories(): string[];
