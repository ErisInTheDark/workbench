/*
 * Exports:
 * - ProjectFileLinkTarget: resolved file or directory navigation target.
 * - ProjectFileLinkTargetType: file or directory target kind.
 * - WorkspaceFileLinkRoot: workspace root identity and navigation mode.
 * - normalizeWorkbenchPath: normalise local paths for display and comparison.
 * - normalizeMarkdownHref: unwrap destinations and Windows absolute-path prefixes.
 * - localFileUriHref: read a local `file://` URI and its `#L` fragment as a `path:line:column` link.
 * - parseCodexFileLinkHref: parse absolute local links with optional line and column.
 * - parseProjectFileLinkLocation: split a mention into its path and optional line and column.
 * - resolveProjectFileLinkTarget: resolve absolute, relative, suffix, and missing references.
 * - resolveLocalImagePath: the absolute path a markdown image destination names, relative to the thread cwd, when it is a raster image.
 * - appendCodexFileLinkLocation: append missing locations to file-link labels.
 * - toProjectRelativeFilePath: resolve paths beneath a project root.
 * - toWorkbenchDisplayPath: prefer project-relative display paths.
 * - toWorkspaceDisplayPath: prefer workspace-qualified display paths using prepared roots.
 */

import { imageMimeTypeForPath } from "workbench-shared/http/image-paths";

export interface ProjectFileLinkTarget {
  absolutePath: string | null;
  columnNumber: number | null;
  exists: boolean;
  lineNumber: number | null;
  openPath: string;
  projectId: string | null;
  relativePath: string;
  targetType: ProjectFileLinkTargetType;
}

export type ProjectFileLinkTargetType = "directory" | "file";

export interface WorkspaceFileLinkRoot {
  id: string;
  openPathMode?: "absolute" | "root-relative" | "workspace-qualified";
  projectId?: string | null;
  rootPath: string;
}

/** One kind of candidate (files or directories), keyed for each way a mention can match it. */
interface CandidatePathSet {
  /** Each path by its comparable form; equal comparable paths keep the last one. */
  byComparable: Map<string, string>;
  /** Workspace-root-relative paths (`root:dir/file`) by their comparable part after the root. */
  byRootRelative: Map<string, string[]>;
  /** Each path's comparable form by its comparable last segment, for suffix matches. */
  byName: Map<string, { comparable: string; path: string }[]>;
}

/** Built once per candidate list: mentions resolve on every streamed render, and scanning thousands of paths each time froze it. */
const candidateIndexes = new WeakMap<readonly string[], { files: CandidatePathSet; directories: CandidatePathSet }>();
const preparedWorkspaceRootsCache = new WeakMap<readonly WorkspaceFileLinkRoot[], {
  root: WorkspaceFileLinkRoot;
  comparablePath: string;
  pathLength: number;
}[]>();

export function normalizeWorkbenchPath(value: string) {
  let normalizedValue = String(value ?? "").trim();
  if (
    (normalizedValue.startsWith("\"") && normalizedValue.endsWith("\""))
    || (normalizedValue.startsWith("'") && normalizedValue.endsWith("'"))
  ) {
    normalizedValue = normalizedValue.slice(1, -1).trim();
  }

  return normalizedValue
    .replace(/^\/([A-Za-z]:[\\/])/, "$1")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}

function isWindowsAbsolutePath(value: string) {
  return /^[A-Za-z]:\//.test(value);
}

function toComparableNormalizedPath(normalizedPath: string) {
  return isWindowsAbsolutePath(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath;
}

export function normalizeMarkdownHref(value: string) {
  let normalized = String(value ?? "").trim();
  if (normalized.startsWith("<") && normalized.endsWith(">")) {
    normalized = normalized.slice(1, -1).trim();
  }

  if (/^\/[A-Za-z]:[\\/]/.test(normalized)) {
    normalized = normalized.slice(1);
  }

  return normalized;
}

/** `file:///C:/x.ts`, `file://localhost/x.ts`, then an optional `#L12`, `#L12C3` or `#L12-L20` fragment. */
const LOCAL_FILE_URI_PATTERN = /^file:\/\/(?:localhost)?(\/[^#?]*)(?:#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?)?$/i;

/** A local `file://` URI as the `path:line:column` form file links read; ranges keep their start, other hosts are not local. */
export function localFileUriHref(value: string) {
  const match = LOCAL_FILE_URI_PATTERN.exec(value.trim());
  if (!match) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[1]).replace(/^\/([A-Za-z]:\/)/, "$1");
  } catch {
    return null;
  }
  const line = match[2] ? `:${match[2]}${match[3] ? `:${match[3]}` : ""}` : "";
  return `${path}${line}`;
}

/** `path:line` or `path:line:column`; the lazy path keeps both numbers out of it. */
const FILE_LOCATION_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;

export function parseCodexFileLinkHref(value: string) {
  const normalizedHref = normalizeMarkdownHref(value);
  if (!normalizedHref) {
    return null;
  }

  let absolutePath = normalizedHref;
  let lineNumber: number | null = null;
  let columnNumber: number | null = null;
  const locationMatch = normalizedHref.match(FILE_LOCATION_PATTERN);
  if (locationMatch) {
    const candidatePath = normalizeWorkbenchPath(locationMatch[1]);
    if (/^(?:[A-Za-z]:\/|\/)/.test(candidatePath)) {
      absolutePath = locationMatch[1];
      lineNumber = Number(locationMatch[2]);
      columnNumber = locationMatch[3] ? Number(locationMatch[3]) : null;
    }
  }

  const normalizedAbsolutePath = normalizeWorkbenchPath(absolutePath);
  if (!/^(?:[A-Za-z]:\/|\/)/.test(normalizedAbsolutePath)) {
    return null;
  }

  return {
    absolutePath: normalizedAbsolutePath,
    columnNumber,
    lineNumber,
  };
}

export function parseProjectFileLinkLocation(value: string) {
  const match = value.match(FILE_LOCATION_PATTERN);
  return match
    ? {
      columnNumber: match[3] ? Number(match[3]) : null,
      lineNumber: Number(match[2]),
      path: match[1],
    }
    : {
      columnNumber: null,
      lineNumber: null,
      path: value,
    };
}

function normalizeComparableProjectPath(value: string) {
  return normalizeWorkbenchPath(value).toLowerCase();
}

function formatWorkspaceRootRelativePath(rootId: string, relativePath: string | null) {
  const normalizedRootId = String(rootId ?? "").trim();
  const normalizedRelativePath = normalizeWorkbenchPath(relativePath ?? "").replace(/^\/+/, "");
  return normalizedRelativePath ? `${normalizedRootId}:${normalizedRelativePath}` : `${normalizedRootId}:`;
}

function formatWorkspaceRootOpenPath(root: WorkspaceFileLinkRoot, relativePath: string | null, absolutePath: string) {
  const mode = root.openPathMode ?? "workspace-qualified";
  const normalizedRelativePath = normalizeWorkbenchPath(relativePath ?? "").replace(/^\/+/, "");
  if (mode === "absolute") {
    const normalizedAbsolutePath = normalizeWorkbenchPath(absolutePath);
    if (normalizedAbsolutePath) {
      return normalizedAbsolutePath;
    }

    const normalizedRootPath = normalizeWorkbenchPath(root.rootPath);
    return normalizedRelativePath ? `${normalizedRootPath}/${normalizedRelativePath}` : normalizedRootPath;
  }

  return mode === "root-relative"
    ? normalizedRelativePath
    : formatWorkspaceRootRelativePath(root.id, normalizedRelativePath);
}

function parseWorkspaceRootRelativePath(value: string) {
  const parsedValue = parseProjectFileLinkLocation(value);
  const normalizedPath = normalizeWorkbenchPath(parsedValue.path).replace(/^\.\//, "");
  const separatorIndex = normalizedPath.indexOf(":");
  if (separatorIndex <= 0 || /^[A-Za-z]:\//.test(normalizedPath)) {
    return null;
  }

  return {
    columnNumber: parsedValue.columnNumber,
    lineNumber: parsedValue.lineNumber,
    relativePath: normalizedPath.slice(separatorIndex + 1).replace(/^\/+/, ""),
    rootId: normalizedPath.slice(0, separatorIndex),
  };
}

function findWorkspaceRootById(workspaceRoots: readonly WorkspaceFileLinkRoot[], rootId: string) {
  const comparableRootId = rootId.toLowerCase();
  return workspaceRoots.find((root) => root.id.toLowerCase() === comparableRootId) ?? null;
}

function findWorkspaceRootByNormalizedPath(workspaceRoots: readonly WorkspaceFileLinkRoot[], normalizedAbsolutePath: string) {
  if (!normalizedAbsolutePath) {
    return null;
  }

  let preparedRoots = preparedWorkspaceRootsCache.get(workspaceRoots);
  if (!preparedRoots) {
    preparedRoots = workspaceRoots.map((root) => {
      const normalizedPath = normalizeWorkbenchPath(root.rootPath);
      return { root, comparablePath: toComparableNormalizedPath(normalizedPath), pathLength: normalizedPath.length };
    });
    preparedWorkspaceRootsCache.set(workspaceRoots, preparedRoots);
  }
  const comparableAbsolutePath = toComparableNormalizedPath(normalizedAbsolutePath);
  let bestMatch: { relativePath: string | null; root: WorkspaceFileLinkRoot } | null = null;
  let bestMatchLength = -1;
  for (const { root, comparablePath, pathLength } of preparedRoots) {
    if (pathLength <= bestMatchLength) continue;
    const relativePath = toNormalizedProjectRelativeFilePath(normalizedAbsolutePath, comparableAbsolutePath, comparablePath, pathLength);
    if (relativePath === null) {
      continue;
    }

    bestMatch = { relativePath, root };
    bestMatchLength = pathLength;
  }

  return bestMatch;
}

function getProjectPathPrefixes(path: string) {
  const normalizedPath = normalizeWorkbenchPath(path);
  const workspacePath = parseWorkspaceRootRelativePath(normalizedPath);
  const rootId = workspacePath?.rootId ?? null;
  const relativePath = workspacePath?.relativePath ?? normalizedPath;
  const segments = relativePath.split("/").filter(Boolean);
  const prefixes: string[] = [];
  for (let depth = 1; depth < segments.length; depth += 1) {
    const prefix = segments.slice(0, depth).join("/");
    prefixes.push(rootId ? formatWorkspaceRootRelativePath(rootId, prefix) : prefix);
  }

  return prefixes;
}

function indexCandidatePaths(byComparable: Map<string, string>): CandidatePathSet {
  const byRootRelative = new Map<string, string[]>();
  const byName = new Map<string, { comparable: string; path: string }[]>();
  for (const [comparable, path] of byComparable) {
    const rootRelative = parseWorkspaceRootRelativePath(path);
    if (rootRelative) {
      const key = normalizeComparableProjectPath(rootRelative.relativePath);
      byRootRelative.set(key, [...byRootRelative.get(key) ?? [], path]);
    }
    const name = comparable.slice(comparable.lastIndexOf("/") + 1);
    byName.set(name, [...byName.get(name) ?? [], { comparable, path }]);
  }
  return { byComparable, byName, byRootRelative };
}

function getCandidateIndex(candidatePaths: readonly string[]) {
  let index = candidateIndexes.get(candidatePaths);
  if (index) return index;
  const files = new Map<string, string>();
  const directories = new Map<string, string>();
  for (const candidatePath of candidatePaths) {
    const normalizedPath = normalizeWorkbenchPath(candidatePath);
    if (normalizedPath) files.set(normalizeComparableProjectPath(normalizedPath), normalizedPath);
    for (const directoryPath of getProjectPathPrefixes(candidatePath)) {
      directories.set(normalizeComparableProjectPath(directoryPath), directoryPath);
    }
  }
  index = { files: indexCandidatePaths(files), directories: indexCandidatePaths(directories) };
  candidateIndexes.set(candidatePaths, index);
  return index;
}

const exactCandidates = (set: CandidatePathSet, comparablePath: string) => {
  const path = set.byComparable.get(comparablePath);
  return path === undefined ? [] : [path];
};

const rootRelativeCandidates = (set: CandidatePathSet, comparablePath: string) => set.byRootRelative.get(comparablePath) ?? [];

/** Candidates whose path ends with `/<comparablePath>`: they share its last segment. */
function suffixCandidates(set: CandidatePathSet, comparablePath: string) {
  const name = comparablePath.slice(comparablePath.lastIndexOf("/") + 1);
  return (set.byName.get(name) ?? []).filter(({ comparable }) => comparable.endsWith(`/${comparablePath}`)).map(({ path }) => path);
}

function getCandidatePathType(path: string, candidatePaths: readonly string[]): ProjectFileLinkTargetType | null {
  const comparablePath = normalizeComparableProjectPath(path);
  const { directories, files } = getCandidateIndex(candidatePaths);
  if (files.byComparable.has(comparablePath)) return "file";
  if (directories.byComparable.has(comparablePath)) return "directory";
  return null;
}

function resolveWorkspaceAbsoluteFileLinkTarget(
  absoluteTarget: NonNullable<ReturnType<typeof parseCodexFileLinkHref>>,
  candidatePaths: readonly string[],
  workspaceRoots: readonly WorkspaceFileLinkRoot[],
): ProjectFileLinkTarget | null {
  const rootMatch = findWorkspaceRootByNormalizedPath(workspaceRoots, absoluteTarget.absolutePath);
  const targetType = rootMatch?.relativePath
    ? getCandidatePathType(formatWorkspaceRootRelativePath(rootMatch.root.id, rootMatch.relativePath), candidatePaths) ?? "file"
    : "directory";
  return rootMatch
    ? {
      absolutePath: rootMatch.root.openPathMode === "absolute" ? absoluteTarget.absolutePath : null,
      columnNumber: absoluteTarget.columnNumber,
      exists: true,
      lineNumber: absoluteTarget.lineNumber,
      openPath: formatWorkspaceRootOpenPath(rootMatch.root, rootMatch.relativePath, absoluteTarget.absolutePath),
      projectId: rootMatch.root.projectId ?? null,
      relativePath: formatWorkspaceRootRelativePath(rootMatch.root.id, rootMatch.relativePath),
      targetType,
    }
    : null;
}

function resolveExplicitWorkspaceFileLinkTarget(
  value: string,
  candidatePaths: readonly string[],
  workspaceRoots: readonly WorkspaceFileLinkRoot[],
): ProjectFileLinkTarget | null {
  const parsedValue = parseWorkspaceRootRelativePath(value);
  if (!parsedValue) {
    return null;
  }

  const root = findWorkspaceRootById(workspaceRoots, parsedValue.rootId);
  const openPath = root ? formatWorkspaceRootOpenPath(root, parsedValue.relativePath, "") : "";
  const relativePath = root ? formatWorkspaceRootRelativePath(root.id, parsedValue.relativePath) : "";
  const targetType = getCandidatePathType(relativePath, candidatePaths) ?? "file";
  return root
    ? {
      absolutePath: root.openPathMode === "absolute" ? openPath : null,
      columnNumber: parsedValue.columnNumber,
      exists: true,
      lineNumber: parsedValue.lineNumber,
      openPath,
      projectId: root.projectId ?? null,
      relativePath,
      targetType,
    }
    : null;
}

function resolvePreferredWorkspaceRootFileLinkTarget(
  value: string,
  candidatePaths: readonly string[],
  threadCwdPath: string,
  workspaceRoots: readonly WorkspaceFileLinkRoot[],
  {
    allowWithoutCandidate,
  }: {
    allowWithoutCandidate: boolean;
  },
): ProjectFileLinkTarget | null {
  const rootMatch = findWorkspaceRootByNormalizedPath(workspaceRoots, normalizeWorkbenchPath(threadCwdPath));
  if (!rootMatch) {
    return null;
  }

  const parsedValue = parseProjectFileLinkLocation(value);
  const normalizedPath = normalizeWorkbenchPath(parsedValue.path).replace(/^\.\//, "");
  if (!normalizedPath || normalizedPath.startsWith("../") || normalizedPath.includes(":")) {
    return null;
  }

  const cwdRootRelativePath = normalizeWorkbenchPath(rootMatch.relativePath ?? "").replace(/^\/+/, "");
  const targetRootRelativePath = cwdRootRelativePath
    ? normalizeWorkbenchPath(`${cwdRootRelativePath}/${normalizedPath}`)
    : normalizedPath;
  const candidatePath = formatWorkspaceRootRelativePath(rootMatch.root.id, targetRootRelativePath);
  const openPath = formatWorkspaceRootOpenPath(rootMatch.root, targetRootRelativePath, "");
  const targetType = getCandidatePathType(candidatePath, candidatePaths);
  const exists = targetType !== null;
  return exists || allowWithoutCandidate && isCompleteProjectRelativeFilePath(targetRootRelativePath)
    ? {
      absolutePath: rootMatch.root.openPathMode === "absolute" ? openPath : null,
      columnNumber: parsedValue.columnNumber,
      exists,
      lineNumber: parsedValue.lineNumber,
      openPath,
      projectId: rootMatch.root.projectId ?? null,
      relativePath: candidatePath,
      targetType: targetType ?? "file",
    }
    : null;
}

function resolveRelativeProjectFileLinkTarget(
  value: string,
  candidatePaths: readonly string[],
  {
    allowSuffixMatch,
  }: {
    allowSuffixMatch: boolean;
  },
): ProjectFileLinkTarget | null {
  const parsedValue = parseProjectFileLinkLocation(value);
  const normalizedPath = normalizeWorkbenchPath(parsedValue.path).replace(/^\.\//, "");
  if (!normalizedPath || normalizedPath.startsWith("../")) {
    return null;
  }

  const comparablePath = normalizeComparableProjectPath(normalizedPath);
  const { directories, files } = getCandidateIndex(candidatePaths);
  const exactMatches = exactCandidates(files, comparablePath);
  if (exactMatches.length === 1) {
    return {
      absolutePath: null,
      columnNumber: parsedValue.columnNumber,
      exists: true,
      lineNumber: parsedValue.lineNumber,
      openPath: exactMatches[0],
      projectId: null,
      relativePath: exactMatches[0],
      targetType: "file",
    };
  }

  const workspaceRootRelativeMatches = rootRelativeCandidates(files, comparablePath);
  if (workspaceRootRelativeMatches.length === 1) {
    return {
      absolutePath: null,
      columnNumber: parsedValue.columnNumber,
      exists: true,
      lineNumber: parsedValue.lineNumber,
      openPath: workspaceRootRelativeMatches[0],
      projectId: null,
      relativePath: workspaceRootRelativeMatches[0],
      targetType: "file",
    };
  }

  if (parsedValue.lineNumber === null && parsedValue.columnNumber === null) {
    const directoryExactMatches = exactCandidates(directories, comparablePath);
    if (directoryExactMatches.length === 1) {
      return {
        absolutePath: null,
        columnNumber: null,
        exists: true,
        lineNumber: null,
        openPath: directoryExactMatches[0],
        projectId: null,
        relativePath: directoryExactMatches[0],
        targetType: "directory",
      };
    }

    const workspaceRootRelativeDirectoryMatches = rootRelativeCandidates(directories, comparablePath);
    if (workspaceRootRelativeDirectoryMatches.length === 1) {
      return {
        absolutePath: null,
        columnNumber: null,
        exists: true,
        lineNumber: null,
        openPath: workspaceRootRelativeDirectoryMatches[0],
        projectId: null,
        relativePath: workspaceRootRelativeDirectoryMatches[0],
        targetType: "directory",
      };
    }
  }

  if (!allowSuffixMatch) {
    return null;
  }

  const suffixMatches = suffixCandidates(files, comparablePath);
  return suffixMatches.length === 1
    ? {
      absolutePath: null,
      columnNumber: parsedValue.columnNumber,
      exists: true,
      lineNumber: parsedValue.lineNumber,
      openPath: suffixMatches[0],
      projectId: null,
      relativePath: suffixMatches[0],
      targetType: "file",
    }
    : parsedValue.lineNumber === null && parsedValue.columnNumber === null
      ? resolveRelativeProjectDirectorySuffixLinkTarget(normalizedPath, candidatePaths)
      : null;
}

function resolveRelativeProjectDirectorySuffixLinkTarget(
  normalizedPath: string,
  candidatePaths: readonly string[],
): ProjectFileLinkTarget | null {
  const suffixMatches = suffixCandidates(getCandidateIndex(candidatePaths).directories, normalizeComparableProjectPath(normalizedPath));
  return suffixMatches.length === 1
    ? {
      absolutePath: null,
      columnNumber: null,
      exists: true,
      lineNumber: null,
      openPath: suffixMatches[0],
      projectId: null,
      relativePath: suffixMatches[0],
      targetType: "directory",
    }
    : null;
}

function isCompleteProjectRelativeFilePath(value: string) {
  const normalizedPath = normalizeWorkbenchPath(value).replace(/^\.\//, "");
  if (
    !normalizedPath
    || normalizedPath.startsWith("../")
    || normalizedPath.includes(":")
    || /^(?:[A-Za-z]:\/|\/)/.test(normalizedPath)
    || !normalizedPath.includes("/")
    || normalizedPath.includes("*")
  ) {
    return false;
  }

  const fileName = normalizedPath.split("/").at(-1) ?? "";
  return /\.[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(fileName);
}

function resolveMissingProjectRelativeFileLinkTarget(value: string): ProjectFileLinkTarget | null {
  const parsedValue = parseProjectFileLinkLocation(value);
  const normalizedPath = normalizeWorkbenchPath(parsedValue.path).replace(/^\.\//, "");
  if (!isCompleteProjectRelativeFilePath(normalizedPath)) {
    return null;
  }

  return {
    absolutePath: null,
    columnNumber: parsedValue.columnNumber,
    exists: false,
    lineNumber: parsedValue.lineNumber,
    openPath: normalizedPath,
    projectId: null,
    relativePath: normalizedPath,
    targetType: "file",
  };
}

export function resolveProjectFileLinkTarget(
  value: string,
  {
    allowSuffixMatch = true,
    candidatePaths = [],
    allowThreadCwdPathWithoutCandidate = false,
    threadCwdPath = "",
    projectRootPath = "",
    workspaceRoots = [],
  }: {
    allowThreadCwdPathWithoutCandidate?: boolean;
    allowSuffixMatch?: boolean;
    candidatePaths?: readonly string[];
    threadCwdPath?: string;
    projectRootPath?: string;
    workspaceRoots?: readonly WorkspaceFileLinkRoot[];
  } = {},
): ProjectFileLinkTarget | null {
  const normalizedValue = normalizeMarkdownHref(value);
  const absoluteTarget = parseCodexFileLinkHref(normalizedValue);
  if (absoluteTarget) {
    const workspaceRelativePath = resolveWorkspaceAbsoluteFileLinkTarget(absoluteTarget, candidatePaths, workspaceRoots);
    if (workspaceRelativePath) {
      return workspaceRelativePath;
    }

    const relativePath = toProjectRelativeFilePath(absoluteTarget.absolutePath, projectRootPath);
    const targetType = relativePath
      ? getCandidatePathType(relativePath, candidatePaths) ?? "file"
      : "file";
    return relativePath
      ? {
        absolutePath: null,
        columnNumber: absoluteTarget.columnNumber,
        exists: true,
        lineNumber: absoluteTarget.lineNumber,
        openPath: relativePath,
        projectId: null,
        relativePath,
        targetType,
      }
      : {
        absolutePath: absoluteTarget.absolutePath,
        columnNumber: absoluteTarget.columnNumber,
        exists: true,
        lineNumber: absoluteTarget.lineNumber,
        openPath: absoluteTarget.absolutePath,
        projectId: null,
        relativePath: absoluteTarget.absolutePath,
        targetType: "file",
      };
  }

  const explicitWorkspaceTarget = resolveExplicitWorkspaceFileLinkTarget(normalizedValue, candidatePaths, workspaceRoots);
  if (explicitWorkspaceTarget) {
    return explicitWorkspaceTarget;
  }

  const preferredWorkspaceTarget = resolvePreferredWorkspaceRootFileLinkTarget(
    normalizedValue,
    candidatePaths,
    threadCwdPath || projectRootPath,
    workspaceRoots,
    { allowWithoutCandidate: allowThreadCwdPathWithoutCandidate },
  );
  if (preferredWorkspaceTarget) {
    return preferredWorkspaceTarget;
  }

  const relativeTarget = resolveRelativeProjectFileLinkTarget(normalizedValue, candidatePaths, {
    allowSuffixMatch,
  });
  if (relativeTarget) {
    return relativeTarget;
  }

  return allowThreadCwdPathWithoutCandidate
    ? resolveMissingProjectRelativeFileLinkTarget(normalizedValue)
    : null;
}

export function resolveLocalImagePath(
  value: string,
  { projectRootPath = "", threadCwdPath = "" }: { projectRootPath?: string; threadCwdPath?: string },
): string | null {
  const href = normalizeWorkbenchPath(normalizeMarkdownHref(value));
  if (!href || !imageMimeTypeForPath(href)) return null;
  if (isWindowsAbsolutePath(href) || href.startsWith("/")) return href;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href)) return null;
  const base = normalizeWorkbenchPath(threadCwdPath || projectRootPath);
  return base ? `${base}/${href.replace(/^(?:\.\/)+/u, "")}` : null;
}

export function appendCodexFileLinkLocation(label: string, href: string) {
  const parsedHref = parseCodexFileLinkHref(href);
  if (!parsedHref?.lineNumber) {
    return label;
  }

  const locationSuffix = `:${parsedHref.lineNumber}${parsedHref.columnNumber !== null ? `:${parsedHref.columnNumber}` : ""}`;
  return label.trimEnd().endsWith(locationSuffix)
    ? label
    : `${label}${locationSuffix}`;
}

export function toProjectRelativeFilePath(absolutePath: string, projectRootPath: string) {
  const normalizedAbsolutePath = normalizeWorkbenchPath(absolutePath);
  const normalizedProjectRootPath = normalizeWorkbenchPath(projectRootPath);
  return toNormalizedProjectRelativeFilePath(
    normalizedAbsolutePath,
    toComparableNormalizedPath(normalizedAbsolutePath),
    toComparableNormalizedPath(normalizedProjectRootPath),
    normalizedProjectRootPath.length,
  );
}

function toNormalizedProjectRelativeFilePath(
  normalizedAbsolutePath: string,
  comparableAbsolutePath: string,
  comparableProjectRootPath: string,
  projectRootPathLength: number,
) {
  if (!normalizedAbsolutePath || !comparableProjectRootPath) {
    return null;
  }

  if (
    comparableAbsolutePath !== comparableProjectRootPath
    && !comparableAbsolutePath.startsWith(`${comparableProjectRootPath}/`)
  ) {
    return null;
  }

  return normalizedAbsolutePath.slice(projectRootPathLength).replace(/^\/+/, "") || null;
}

export function toWorkbenchDisplayPath(path: string, projectRootPath: string) {
  const normalizedPath = normalizeWorkbenchPath(String(path ?? "").trim());
  return toNormalizedWorkbenchDisplayPath(normalizedPath, normalizeWorkbenchPath(projectRootPath));
}

function toNormalizedWorkbenchDisplayPath(normalizedPath: string, normalizedProjectRootPath: string) {
  if (!normalizedPath) {
    return null;
  }

  const comparablePath = toComparableNormalizedPath(normalizedPath);
  const comparableProjectRootPath = toComparableNormalizedPath(normalizedProjectRootPath);
  const projectRelativePath = toNormalizedProjectRelativeFilePath(
    normalizedPath, comparablePath, comparableProjectRootPath, normalizedProjectRootPath.length,
  );
  if (projectRelativePath) {
    return projectRelativePath;
  }

  if (normalizedProjectRootPath) {
    const rootIndex = comparablePath.indexOf(`${comparableProjectRootPath}/`);
    if (rootIndex >= 0) {
      return normalizedPath.slice(rootIndex + normalizedProjectRootPath.length + 1).replace(/^\/+/, "") || ".";
    }
  }

  return normalizedPath;
}

export function toWorkspaceDisplayPath(
  filePath: string,
  {
    projectRootPath = "",
    workspaceRoots = [],
  }: {
    projectRootPath?: string;
    workspaceRoots?: readonly WorkspaceFileLinkRoot[];
  } = {},
) {
  const normalizedPath = normalizeWorkbenchPath(String(filePath ?? "").trim());
  if (!normalizedPath) {
    return null;
  }

  const workspaceRootMatch = findWorkspaceRootByNormalizedPath(workspaceRoots, normalizedPath);
  if (workspaceRootMatch) {
    return formatWorkspaceRootRelativePath(workspaceRootMatch.root.id, workspaceRootMatch.relativePath);
  }

  return toNormalizedWorkbenchDisplayPath(normalizedPath, normalizeWorkbenchPath(projectRootPath));
}
