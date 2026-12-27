/*
 * Exports:
 * - isDaemonProject: whether a logical project is a daemon's own workspace, holding its chats.
 * - isDaemonOwnedProject: whether a logical project's folders are each daemon's own and can't be hidden.
 */

/** A daemon's own scratch workspace project, one per daemon. */
export function isDaemonProject(matchKey: string) {
  return matchKey.startsWith("daemon://");
}

/** Workbench Library and daemon projects hold each daemon's own Workbench folder; apps never hide them. */
export function isDaemonOwnedProject(matchKey: string) {
  return matchKey === "workbench-library" || isDaemonProject(matchKey);
}
