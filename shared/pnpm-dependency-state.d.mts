/*
 * Exports:
 * - hasDependencyDrift: whether installed dependencies differ from the lockfile.
 * - readInstalledVersion: the installed version one importer resolves a dependency to, without peer suffixes.
 */
export function hasDependencyDrift(root: string): Promise<boolean>;
export function readInstalledVersion(root: string, importer: string, name: string): Promise<string | null>;
