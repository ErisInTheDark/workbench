/*
 * Exports:
 * - ProjectFolderOption: one selectable daemon folder (location facts plus owning project identity); `byRecentLaunch` orders folders newest thread launch first;
 *   `sectionsByRecentLaunch` groups them per owning project the same way.
 * - ProjectFolderAddress: per-daemon shortest folder suffixes, url-address derivation and resolution over a folder universe,
 *   agents' `<host>[:<folder>]` addresses (matching, and the address each folder answers to), display paths with or without
 *   their daemon, and the checkout a worktree shares.
 * - projectFolderOptions: build the folder universe from logical and plain project facts.
 */
import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "../../types.ts";
import type { ProjectLocationReference } from "./project-location.ts";

export interface ProjectFolderOption {
  target: ProjectLocationReference;
  daemonId: string;
  hostname: string;
  name: string;
  rootPath: string;
  displayPath?: string;
  project: WorkbenchProjectOption | null;
  ownerProjectId: string;
}

export namespace ProjectFolderOption {
  /** Folders with a launched thread first, newest launch first; the rest keep their input order. */
  export function byRecentLaunch<Folder extends { target: ProjectLocationReference }>(
    folders: readonly Folder[],
    launches: readonly { target: ProjectLocationReference; revision: number }[],
  ): Folder[] {
    const newest = new Map<string, number>();
    for (const launch of launches) {
      const key = folderKey(launch.target);
      newest.set(key, Math.max(newest.get(key) ?? launch.revision, launch.revision));
    }
    return folders
      .map((folder, index) => ({ folder, index, revision: newest.get(folderKey(folder.target)) ?? -1 }))
      .sort((left, right) => right.revision - left.revision || left.index - right.index)
      .map(entry => entry.folder);
  }

  /** Folders in one section per owning project, each section and its folders newest thread launch first. */
  export function sectionsByRecentLaunch<Folder extends { target: ProjectLocationReference; ownerProjectId: string }>(
    folders: readonly Folder[],
    launches: readonly { target: ProjectLocationReference; revision: number }[],
  ): Array<{ ownerProjectId: string; folders: Folder[] }> {
    const sections = new Map<string, Folder[]>();
    for (const folder of byRecentLaunch(folders, launches)) {
      const section = sections.get(folder.ownerProjectId);
      if (section) section.push(folder);
      else sections.set(folder.ownerProjectId, [folder]);
    }
    return [...sections].map(([ownerProjectId, members]) => ({ ownerProjectId, folders: members }));
  }
}

type FolderAddressEntry = { folder: ProjectFolderOption; address: string[] };
type AddressedFolder = {
  hostname: string;
  rootPath: string;
  project?: Pick<WorkbenchProjectOption, "kind" | "workspacePath"> | null;
};
type FolderAddressIndex = {
  entries: readonly Readonly<FolderAddressEntry>[];
  byKey: ReadonlyMap<string, Readonly<FolderAddressEntry>>;
};

/**
 * Every route read and link resolves folders against the same universe, and each derivation compares every folder's
 * suffixes with every other's; the universe is replaced, never edited, so its addresses are derived once.
 */
const addressIndexes = new WeakMap<readonly ProjectFolderOption[], FolderAddressIndex>();

function addressIndex(folders: readonly ProjectFolderOption[]): FolderAddressIndex {
  const cached = addressIndexes.get(folders);
  if (cached) return cached;
  const bare = ProjectFolderAddress.suffixes(folders);
  const bareCounts = new Map<string, number>();
  for (const suffix of bare) {
    const key = suffix.join("/").toLowerCase();
    bareCounts.set(key, (bareCounts.get(key) ?? 0) + 1);
  }
  const entries = folders.map((folder, index) => {
    const suffix = bare[index];
    return {
      folder,
      address: (bareCounts.get(suffix.join("/").toLowerCase()) ?? 0) > 1 ? [folder.hostname, ...suffix] : suffix,
    };
  });
  const byKey = new Map<string, FolderAddressEntry>();
  for (const entry of entries) if (!byKey.has(folderKey(entry.folder.target))) byKey.set(folderKey(entry.folder.target), entry);
  const index = { entries, byKey };
  addressIndexes.set(folders, index);
  return index;
}

function folderKey(target: ProjectLocationReference) {
  return `${target.daemonId}/${target.projectId}`;
}

function folderPathParts(rootPath: string) {
  const parts = rootPath.replace(/\\/gu, "/").split("/").filter(Boolean);
  const worktreeIndex = parts.findIndex((part, index) =>
    part === ".workbench" && parts[index + 1] === "worktrees" && index + 3 === parts.length);
  if (worktreeIndex >= 0) parts[parts.length - 1] = `+${parts[parts.length - 1]!}`;
  return parts;
}

function addressMatches(address: readonly string[], parts: readonly string[]) {
  return address.length === parts.length && address.every((part, index) => part === parts[index]);
}

function isSuffixOf(address: readonly string[], parts: readonly string[]) {
  return address.length > 0 && address.length <= parts.length
    && address.every((part, index) => parts[parts.length - address.length + index] === part);
}

/** Every folder available to the sidebar folder picker: logical locations first, then observed and plain-project folders. */
export function projectFolderOptions(
  logicalProjects: readonly WorkbenchLogicalProject[],
  plainProjects: readonly WorkbenchProjectOption[] = [],
  attached: { daemonId: ProjectLocationReference["daemonId"]; hostname: string } | null = null,
): ProjectFolderOption[] {
  const byKey = new Map<string, ProjectFolderOption>();
  const add = (option: ProjectFolderOption) => {
    const key = folderKey(option.target);
    if (!byKey.has(key)) byKey.set(key, option);
  };
  for (const project of logicalProjects) {
    for (const location of project.locations) {
      add({
        target: location.target,
        daemonId: location.daemonId,
        hostname: location.hostname,
        name: location.name,
        rootPath: location.rootPath,
        displayPath: location.displayPath,
        project: location.project,
        ownerProjectId: project.id,
      });
    }
    for (const location of project.observedLocations ?? []) {
      add({
        target: { daemonId: location.daemonId, projectId: location.projectId },
        daemonId: location.daemonId,
        hostname: location.hostname,
        name: location.project.name,
        rootPath: location.rootPath,
        project: location.project,
        ownerProjectId: project.id,
      });
    }
  }
  if (attached) {
    for (const project of plainProjects) {
      add({
        target: { daemonId: attached.daemonId, projectId: project.id },
        daemonId: attached.daemonId,
        hostname: attached.hostname,
        name: project.name,
        rootPath: project.rootPath,
        displayPath: project.relativePath,
        project,
        ownerProjectId: project.id,
      });
    }
  }
  return [...byKey.values()];
}

function normalizedPath(value: string) {
  return value.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

export namespace ProjectFolderAddress {
  /**
   * A folder's display path with its `<host>:` prefix shown or dropped: qualified paths read `host:/suffix` (absolute
   * paths keep their own root), bare ones drop the leading slash. Accepts either form.
   */
  export function displayPath(path: string, hostname: string, showDaemon: boolean) {
    const prefix = `${hostname}:`;
    const unqualified = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (!showDaemon) return unqualified.startsWith("/") ? unqualified.slice(1) : unqualified;
    return /^(?:\/|[A-Za-z]:\/)/u.test(unqualified) ? `${prefix}${unqualified}` : `${prefix}/${unqualified}`;
  }

  /** The checkout a folder belongs to: a Workbench worktree's main checkout, else the folder itself, normalised for comparison. */
  export function checkoutRoot(rootPath: string) {
    const parts = normalizedPath(rootPath).split("/");
    const worktree = parts.length >= 3 && parts.at(-3) === ".workbench" && parts.at(-2) === "worktrees";
    return worktree ? parts.slice(0, -3).join("/") : parts.join("/");
  }

  /** Splits an agent's `<host>[:<folder>]` at its first colon; the folder may hold colons of its own, such as a drive letter. */
  export function parseHost(address: string): { host: string; folder: string | null } {
    const separator = address.indexOf(":");
    return separator < 0 ? { host: address, folder: null }
      : { host: address.slice(0, separator), folder: address.slice(separator + 1) || null };
  }

  /**
   * Folders on `host` (case-insensitive) whose root path, or workspace file, is `folder` or ends with it as whole segments;
   * every folder there without one. A checkout holding a workspace file is two projects at one root: its folder address
   * names the git project, and the workspace answers by its file.
   */
  export function matchHost<Folder extends AddressedFolder>(folders: readonly Folder[], host: string, folder: string | null): Folder[] {
    const wanted = folder ? normalizedPath(folder) : null;
    const names = (path: string | undefined) => {
      const normalized = path === undefined ? null : normalizedPath(path);
      return normalized !== null && (normalized === wanted || normalized.endsWith(`/${wanted}`));
    };
    const matches = folders.filter(candidate => candidate.hostname.toLowerCase() === host.toLowerCase()
      && (!wanted || names(candidate.rootPath) || names(candidate.project?.workspacePath)));
    const roots = new Set(matches.map(candidate => normalizedPath(candidate.rootPath)));
    const checkouts = matches.filter(candidate => candidate.project?.kind === "git");
    return roots.size === 1 && checkouts.length === 1 ? checkouts : matches;
  }

  /** The `<host>:<path>` an agent names a folder by: a workspace's file, else its root. */
  export function address(folder: AddressedFolder) {
    return `${folder.hostname}:${folder.project?.workspacePath ?? folder.rootPath}`;
  }

  /** Each folder's shortest path suffix unique among the given folders on its daemon; worktrees marked `+name`. Input order. */
  export function suffixes(folders: readonly { target: ProjectLocationReference; rootPath: string }[]): string[][] {
    const suffixCounts = new Map<string, number>();
    const parts = folders.map(folder => folderPathParts(folder.rootPath));
    folders.forEach((folder, index) => {
      for (let count = 1; count <= parts[index]!.length; count += 1) {
        const key = `${folder.target.daemonId.toLowerCase()}:${parts[index]!.slice(-count).join("/").toLowerCase()}`;
        suffixCounts.set(key, (suffixCounts.get(key) ?? 0) + 1);
      }
    });
    return folders.map((folder, index) => {
      const own = parts[index]!;
      return own.map((_, count) => own.slice(-(count + 1)))
        .find(candidate => suffixCounts.get(`${folder.target.daemonId.toLowerCase()}:${candidate.join("/").toLowerCase()}`) === 1)
        ?? own;
    });
  }

  /** Derive every folder's url address at once: shortest daemon-unique path suffix, hostname prefix only on cross-daemon collisions. */
  export function forAll(folders: readonly ProjectFolderOption[]): FolderAddressEntry[] {
    return addressIndex(folders).entries.map(entry => ({ folder: entry.folder, address: [...entry.address] }));
  }

  export function forFolder(folders: readonly ProjectFolderOption[], target: ProjectLocationReference): string[] {
    return [...addressIndex(folders).byKey.get(folderKey(target))?.address ?? []];
  }

  /** Resolve a url folder address to one folder. Ambiguous or unknown addresses select nothing, never the wrong folder. */
  export function resolve(folders: readonly ProjectFolderOption[], address: readonly string[]): ProjectFolderOption | null {
    if (!address.length) return null;
    const { entries } = addressIndex(folders);
    const onHost = (entry: FolderAddressEntry) => entry.folder.hostname.toLowerCase() === address[0].toLowerCase();
    const exact = entries.filter(entry => addressMatches(address, entry.address));
    if (exact.length === 1) return exact[0].folder;
    if (exact.length > 1) return null;
    const fallback = entries.filter(entry => {
      const parts = folderPathParts(entry.folder.rootPath);
      return isSuffixOf(address, parts) || onHost(entry) && isSuffixOf(address.slice(1), parts);
    });
    return fallback.length === 1 ? fallback[0].folder : null;
  }
}
