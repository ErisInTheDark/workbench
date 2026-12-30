/*
 * Exports:
 * - remoteProjectAddress: a network remote identity's address without its scheme; null for local and file remotes.
 * - presentationProjectLabel: the label a new logical project is stored with.
 */

export function remoteProjectAddress(identityKey: string) {
  return identityKey.startsWith("remote://") && !identityKey.startsWith("remote://file:")
    ? identityKey.slice("remote://".length) : null;
}

/** Its remote address, else its first folder's path. */
export function presentationProjectLabel(identityKey: string, rootPath: string) {
  return remoteProjectAddress(identityKey) ?? rootPath;
}
