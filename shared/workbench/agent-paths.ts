/*
 * Exports:
 * - normalizeWorkbenchAgentPath: canonical `library:agents/...md` path, or null for anything else.
 * - getWorkbenchAgentPathLabel: compact display label of a canonical agent path.
 * - areWorkbenchAgentPathsEqual: compare agent paths by canonical form.
 */

const LIBRARY_AGENT_PREFIX = "library:";
const LIBRARY_AGENT_DIRECTORY = "agents/";
const MARKDOWN_FILE_SUFFIX = ".md";
const TEMPLATE_MARKDOWN_FILE_SUFFIX = ".template.md";

function normalizePathText(value: string) {
  return value.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
}

function hasSafeRelativeParts(value: string) {
  return value.split("/").every((part) => part && part !== "." && part !== "..");
}

function isRelativeMarkdownAgentPath(value: string) {
  return hasSafeRelativeParts(value)
    && value.endsWith(MARKDOWN_FILE_SUFFIX)
    && !value.endsWith(TEMPLATE_MARKDOWN_FILE_SUFFIX);
}

export function normalizeWorkbenchAgentPath(value: string | null | undefined) {
  if (typeof value !== "string") {
    return null;
  }

  const normalizedPath = normalizePathText(value);
  if (
    !normalizedPath
    || normalizedPath.startsWith("/")
    || /^[a-z]:\//iu.test(normalizedPath)
  ) {
    return null;
  }

  const libraryPath = normalizedPath.startsWith(LIBRARY_AGENT_PREFIX)
    ? normalizedPath.slice(LIBRARY_AGENT_PREFIX.length).replace(/^\/+/, "")
    : normalizedPath;
  return isRelativeMarkdownAgentPath(libraryPath) && libraryPath.startsWith(LIBRARY_AGENT_DIRECTORY)
    ? `${LIBRARY_AGENT_PREFIX}${libraryPath}`
    : null;
}

export function getWorkbenchAgentPathLabel(value: string | null | undefined) {
  const fileName = normalizeWorkbenchAgentPath(value)?.split("/").at(-1) ?? "";
  return fileName.replace(/\.md$/iu, "") || null;
}

export function areWorkbenchAgentPathsEqual(left: string | null | undefined, right: string | null | undefined) {
  return normalizeWorkbenchAgentPath(left) === normalizeWorkbenchAgentPath(right);
}
