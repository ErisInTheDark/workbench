/*
 * Exports:
 * - hasGitConflictMarkers: whether text still holds a line Git writes to mark a conflict (`<<<<<<<`, `=======`,
 *   `>>>>>>>`), so scratch-file resolutions are refused until every conflict is settled.
 */
const MARKER = /^(?:<{7}|>{7})(?: |$)|^={7}$/mu;

export function hasGitConflictMarkers(text: string) {
  return MARKER.test(text);
}
