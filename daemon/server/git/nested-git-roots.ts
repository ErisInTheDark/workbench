/*
 * Exports:
 * - NestedGitCatalogProject: catalogue fields nested root discovery reads.
 * - NestedGitRootFacts/NestedGitRoot: Git arc root for a linked worktree (of the root or a submodule in it) or populated
 *   submodule inside a project root, with its kind, its keep mode (submodules), the containing root, and its own catalogue
 *   owner when it has one.
 * - isNestedGitRoot: narrow a workspace root to a nested root.
 * - isNestedGitWorktreeRoot/isNestedGitSubmoduleRoot: narrow a workspace root to one nested kind.
 * - listNestedGitRoots: a project's nested roots, beside its configured ones; roots Git refuses as foreign-owned stay out.
 * - withNestedGitRoots: add a project's nested roots to its Git arc roots.
 * - isConfiguredMultiRoot: whether a project has several catalogue roots, ignoring nested and machine roots.
 * - qualifiesGitArcRoot: whether Git arc paths in a root carry its `id:` prefix; machine roots never do.
 * - claimSnapshotsFor: split claim stats by owning catalogue project, so catalogued nested paths count for the nested
 *   folder itself and uncatalogued ones for their containing root.
 */
import path from "node:path";
import { isSamePath } from "workbench-shared/same-path";
import { logProcess } from "workbench-shared/process/process-log";
import type { WorkbenchProjectOption } from "workbench-shared/types";

import { readNestedGitWorktrees, readPopulatedGitSubmodules, resolveGitDirectory } from "../lib/git";
import { GitSubmodule } from "../lib/git-config-text";
import { isPathWithinRoot, normalizeRelativePath } from "../lib/project-paths";
import type { ResolvedProjectRoot } from "../lib/project";
import { isTrustedGitRepository } from "../lib/workbench/git/git-repository-trust";
import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import type { WorkbenchGitClaimSnapshot } from "../stats/git-claim-observation";
import { isMachineGitArcRoot } from "./machine-git-arc-roots";

/** Refused roots already logged, so a stray folder reports once per process, not on every arc call. */
const refusedRoots = new Set<string>();

export type NestedGitCatalogProject = Pick<WorkbenchProjectOption, "id" | "kind" | "rootPath" | "roots">;

interface CatalogueOwner { projectId: string; rootId: string }
interface Uncatalogued { projectId: null; rootId: null }

/**
 * How a submodule's work is kept. `registeredBy`: the checkout whose `.gitmodules` registers it, which records its pin.
 * `pinned`: that checkout records this root's HEAD moves; floating (`ignore = all`) roots never do. `patch`: the
 * `registeredBy`-relative patch file holding this root's changes against its pin.
 */
export type NestedGitSubmoduleKeep =
  | { kind: "submodule"; mode: "commits"; pinned: boolean; registeredBy: string }
  | { kind: "submodule"; mode: "patch"; patch: string; registeredBy: string };

/** `containingRootId`: the configured root the nested repository sits in. Patch roots are never catalogued. */
export type NestedGitRootFacts = { containingRootId: string } & (
  | ({ kind: "worktree" } & CatalogueOwner)
  | (Extract<NestedGitSubmoduleKeep, { mode: "commits" }> & (CatalogueOwner | Uncatalogued))
  | (Extract<NestedGitSubmoduleKeep, { mode: "patch" }> & Uncatalogued)
);

export interface NestedGitRoot extends ResolvedProjectRoot {
  nested: NestedGitRootFacts;
  /** Relative to the containing root, forward slashes. */
  relativePath: string;
}

function isStrictlyInside(candidate: string, root: string) {
  return !isSamePath(candidate, root) && isPathWithinRoot(candidate, root);
}

async function readPopulatedSubmodules(checkout: string) {
  return (await readPopulatedGitSubmodules(checkout)).map(({ absolute, registeredBy, submodule }) => ({
    absolute,
    keep: submodule.patch
      ? { kind: "submodule", mode: "patch", patch: submodule.patch, registeredBy }
      : { kind: "submodule", mode: "commits", pinned: GitSubmodule.recordsPins(submodule), registeredBy },
  } satisfies { absolute: string; keep: NestedGitSubmoduleKeep }));
}

function submoduleFacts(
  keep: NestedGitSubmoduleKeep,
  containingRootId: string,
  owner: NestedGitCatalogProject | undefined,
): NestedGitRootFacts {
  if (keep.mode === "patch") return { ...keep, containingRootId, projectId: null, rootId: null };
  return owner
    ? { ...keep, containingRootId, projectId: owner.id, rootId: owner.roots[0]!.id }
    : { ...keep, containingRootId, projectId: null, rootId: null };
}

export function isNestedGitRoot(root: ResolvedProjectRoot): root is NestedGitRoot {
  return "nested" in root && typeof root.nested === "object" && root.nested !== null;
}

export function isNestedGitWorktreeRoot(root: ResolvedProjectRoot): root is NestedGitRoot & { nested: { kind: "worktree" } } {
  return isNestedGitRoot(root) && root.nested.kind === "worktree";
}

export function isNestedGitSubmoduleRoot(root: ResolvedProjectRoot): root is NestedGitRoot & { nested: { kind: "submodule" } } {
  return isNestedGitRoot(root) && root.nested.kind === "submodule";
}

function rootIdText(value: string) {
  return value.trim().replace(/[:\s]+/gu, "-") || "nested";
}

/**
 * Worktrees join only when catalogued: their registries resolve owners through the catalogue, which rejects unregistered
 * locations. Populated submodules join whether or not they are catalogued; uncatalogued ones are owned through their
 * containing project. Neither joins when Git refuses it as another user's: one stray folder must not fail every arc call.
 * A basename id is used unless it collides; colliding roots use their containing-root path, so an id never depends on
 * which siblings exist.
 */
export async function listNestedGitRoots(
  configured: readonly ResolvedProjectRoot[],
  catalogProjects: readonly NestedGitCatalogProject[],
): Promise<NestedGitRoot[]> {
  const found: Array<{ absolute: string; containing: ResolvedProjectRoot; facts: NestedGitRootFacts }> = [];
  const known = (absolute: string) => found.some(item => isSamePath(item.absolute, absolute))
    || configured.some(root => isSamePath(root.root, absolute));
  const ownerOf = (absolute: string) => catalogProjects.find(candidate => candidate.kind === "git"
    && candidate.roots.length > 0 && isSamePath(candidate.rootPath, absolute));
  for (const root of configured) {
    if (isMachineGitArcRoot(root)) continue;
    const inside = catalogProjects.filter(candidate => candidate.kind === "git"
      && candidate.roots.length > 0 && isStrictlyInside(candidate.rootPath, root.root));
    const registered = inside.length ? await readNestedGitWorktrees(root.root) : [];
    for (const owner of inside) {
      const absolute = path.resolve(owner.rootPath);
      if (known(absolute) || !registered.some(candidate => isSamePath(candidate, absolute))) continue;
      if (!await resolveGitDirectory(absolute)) continue;
      found.push({ absolute, containing: root, facts: { kind: "worktree", containingRootId: root.id, projectId: owner.id, rootId: owner.roots[0].id } });
    }
    for (const { absolute, keep } of await readPopulatedSubmodules(root.root)) {
      if (known(absolute)) continue;
      found.push({ absolute, containing: root, facts: submoduleFacts(keep, root.id, keep.mode === "commits" ? ownerOf(absolute) : undefined) });
    }
  }
  const usable: typeof found = [];
  for (const item of found) {
    if (await isTrustedGitRepository(item.absolute)) usable.push(item);
    else if (!refusedRoots.has(item.absolute)) {
      refusedRoots.add(item.absolute);
      logProcess({
        source: "GIT", subject: `nested root ${item.absolute.slice(0, 200)}`, status: "skipped",
        detail: "owned by another user, so Git refuses it; it stays outside its containing project's arc",
      });
    }
  }
  const taken = new Set(configured.flatMap(({ id, name }) => [id.toLowerCase(), name.toLowerCase()]));
  const basenameCounts = new Map<string, number>();
  for (const { absolute } of usable) {
    const key = rootIdText(path.basename(absolute)).toLowerCase();
    basenameCounts.set(key, (basenameCounts.get(key) ?? 0) + 1);
  }
  const nested: NestedGitRoot[] = [];
  for (const { absolute, containing, facts } of usable) {
    const name = path.basename(absolute);
    const relativePath = normalizeRelativePath(path.relative(containing.root, absolute));
    const basenameId = rootIdText(name);
    const id = taken.has(basenameId.toLowerCase()) || basenameCounts.get(basenameId.toLowerCase())! > 1
      ? rootIdText(relativePath.replace(/\/+/gu, "-"))
      : basenameId;
    if (taken.has(id.toLowerCase()) || nested.some(root => root.id.toLowerCase() === id.toLowerCase())) {
      logProcess({
        source: "GIT", subject: `nested root ${id.slice(0, 200)}`, status: "skipped",
        detail: "ambiguous id; the nested repository stays outside its containing project's arc",
      });
      continue;
    }
    nested.push({ id, name, relativePath, root: absolute, rootPath: normalizeRelativePath(absolute), nested: facts });
  }
  return nested;
}

export async function withNestedGitRoots(
  resolution: AgentEndpointProjectResolution,
  catalogProjects: readonly NestedGitCatalogProject[],
): Promise<AgentEndpointProjectResolution> {
  const configured = resolution.project.roots;
  const nested = await listNestedGitRoots(configured, catalogProjects);
  if (!nested.length) return resolution;
  return { ...resolution, project: { ...resolution.project, roots: [...configured, ...nested] } };
}

export function isConfiguredMultiRoot(project: AgentEndpointProjectResolution) {
  return project.project.roots.filter(root => !isNestedGitRoot(root) && !isMachineGitArcRoot(root)).length > 1;
}

/** Machine roots never qualify: their paths read as absolute machine paths instead. */
export function qualifiesGitArcRoot(project: AgentEndpointProjectResolution, root: ResolvedProjectRoot) {
  if (isMachineGitArcRoot(root)) return false;
  return isNestedGitRoot(root) || isConfiguredMultiRoot(project);
}

export function claimSnapshotsFor(
  base: Omit<WorkbenchGitClaimSnapshot, "projectId" | "roots">,
  project: AgentEndpointProjectResolution,
  rootPaths: ReadonlyArray<{ paths: string[]; root: ResolvedProjectRoot }>,
): WorkbenchGitClaimSnapshot[] {
  const own = new Map<string, string[]>();
  const snapshots: WorkbenchGitClaimSnapshot[] = [];
  for (const { paths, root } of rootPaths) {
    if (!isNestedGitRoot(root)) {
      own.set(root.id, [...own.get(root.id) ?? [], ...paths]);
    } else if (root.nested.projectId !== null) {
      snapshots.push({ ...base, projectId: root.nested.projectId, roots: [{ paths, rootId: root.nested.rootId }] });
    } else {
      const containing = root.nested.containingRootId;
      own.set(containing, [...own.get(containing) ?? [], ...paths.map(file => `${root.relativePath}/${file}`)]);
    }
  }
  return own.size
    ? [{ ...base, projectId: project.project.id, roots: [...own].map(([rootId, paths]) => ({ paths, rootId })) }, ...snapshots]
    : snapshots;
}
