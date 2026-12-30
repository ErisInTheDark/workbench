/*
 * Exports:
 * - gitRefusal: Git's own message for an expected refusal (dirty files in the way, an occupied branch, a taken name),
 *   without paths or URLs, else the fallback.
 */

export function gitRefusal(error: unknown, fallback: string) {
  const fields = error && typeof error === "object" ? error as { stderr?: unknown; message?: unknown } : {};
  const text = [fields.stderr, fields.message].filter(value => typeof value === "string").join("\n");
  if (/would be overwritten/u.test(text)) return "Changes here would be overwritten. Commit or stash them first.";
  if (/already (checked out|used by worktree)/u.test(text)) return "That branch is already open in another worktree.";
  if (/already exists/u.test(text)) return "That name is already taken.";
  return fallback;
}
