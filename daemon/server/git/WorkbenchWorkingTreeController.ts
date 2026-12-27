/*
 * Exports:
 * - default WorkbenchWorkingTreeController: own project-bound reads, live claim admission and drained mutations, whose
 *   submodule commits bump their pins.
 */
import type {
  WorkingTreeFileRequest, WorkingTreeMutation, WorkingTreeRead, WorkingTreeRepository, WorkingTreeSummary,
} from "workbench-shared/workbench/git/working-tree-contracts";
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import GitArcRegistry, { getGitArcLiveClaimPaths, type GitArcRegistryEntry } from "../lib/workbench/git/GitArcRegistry";
import type { GitArcThreadIdentityResolver } from "../lib/workbench/git/git-arc-thread-identity";
import WorkbenchWorkingTreeRepository from "../lib/workbench/git/WorkbenchWorkingTreeRepository";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import WorkbenchNestedRootLanding from "./WorkbenchNestedRootLanding";
import type { createWorktreeGitTransitions } from "./worktree-git-transitions";

/** A claim owns a working-tree file when its live paths overlap the file or the file's rename source. */
function claimsFile(paths: GitArcPathSet, file: { oldPath?: string | null; path: string }) {
  return paths.overlaps(file.path) || Boolean(file.oldPath && paths.overlaps(file.oldPath));
}

type RepositoryPort = Pick<WorkbenchWorkingTreeRepository, "git" | "read" | "summary" | "diff" | "preview" | "mutate">;
interface Options {
  resolveProject(projectId: string): Promise<{ roots: Array<{ id: string; name: string; rootPath: string }> }>;
  resolveIdentity: GitArcThreadIdentityResolver;
  readOwner(threadId: string): Promise<WorkingTreeRepository["owners"][number] | null>;
  transitions: Pick<ReturnType<typeof createWorktreeGitTransitions>, "read" | "run" | "runMany">;
  openRepository?(cwd: string): Promise<RepositoryPort | null>;
  listClaims?(git: WorkbenchGitRepository): Promise<GitArcRegistryEntry[]>;
  /** Lines never carry Git stderr, which can quote source lines. */
  log?: ProcessLogPort;
  now?(): number;
}

export default class WorkbenchWorkingTreeController {
  private disposed = false;
  private readonly reads = new Map<string, Promise<WorkingTreeRead>>();
  private readonly summaries = new Map<string, Promise<WorkingTreeSummary>>();
  private readonly completedReads = new Map<string, { data: WorkingTreeRead; expires: number }>();
  private cacheGeneration = {};
  private readonly operations = new Set<Promise<object>>();
  private readonly inspections = new Map<string, { snapshot: WorkingTreeRepository; expires: number }>();
  private readonly inspecting = new Map<string, Promise<WorkingTreeRepository>>();
  private readonly log: ProcessLogPort;

  constructor(private readonly options: Options) {
    this.log = options.log ?? logProcess;
  }

  async dispose() {
    this.disposed = true;
    await Promise.allSettled([...this.operations]);
    this.reads.clear();
    this.summaries.clear();
    this.completedReads.clear();
    this.inspections.clear();
    this.inspecting.clear();
  }

  private async run<T extends object>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error("Working tree is reloading.");
    const pending = operation();
    this.operations.add(pending);
    try { return await pending; }
    catch (error) {
      // Git stderr may contain source lines. Do not include it in diagnostics.
      this.log({ source: "GIT", subject: "working-tree operation", status: "failed", detail: "returned to its caller" });
      throw error;
    } finally { this.operations.delete(pending); }
  }

  private async roots(projectId: string) {
    const project = await this.options.resolveProject(projectId);
    const roots: Array<{ id: string; name: string; repository: RepositoryPort }> = [];
    const errors: WorkingTreeRead["errors"] = [];
    for (const root of project.roots) {
      try {
        const repository = this.options.openRepository ? await this.options.openRepository(root.rootPath)
          : await WorkbenchGitRepository.tryOpen(root.rootPath).then(git => git ? new WorkbenchWorkingTreeRepository(git) : null);
        if (repository && !roots.some(root => root.repository.git.root === repository.git.root)) roots.push({ id: root.id, name: root.name, repository });
      } catch {
        this.log({ source: "GIT", subject: `working-tree discovery root ${root.id}`, status: "failed" });
        errors.push({ rootId: root.id, message: "Unable to open this repository. Check Git access." });
      }
    }
    return { roots, errors };
  }

  private async claims(git: WorkbenchGitRepository) {
    return this.options.listClaims ? await this.options.listClaims(git)
      : await new GitArcRegistry(git, this.options.resolveIdentity).list();
  }

  /** Each claim with its live paths indexed once, so file checks never scan every claimed path. */
  private async indexedClaims(git: WorkbenchGitRepository) {
    return (await this.claims(git)).map(claim => ({ claim, paths: new GitArcPathSet(getGitArcLiveClaimPaths(claim)) }));
  }

  private async attachClaims(snapshot: WorkingTreeRepository, git: WorkbenchGitRepository) {
    const claims = await this.indexedClaims(git);
    const ownerIds = new Set<string>();
    const files = snapshot.files.map(file => ({
      ...file,
      ownerIds: claims.filter(({ paths }) => claimsFile(paths, file))
        .map(({ claim }) => { ownerIds.add(claim.threadId); return claim.threadId; }),
    }));
    const owners: WorkingTreeRepository["owners"] = [];
    for (const id of ownerIds) {
      claims.find(({ claim }) => claim.threadId === id)!;
      const owner = await this.options.readOwner(id);
      if (owner) owners.push(owner);
    }
    return { ...snapshot, files, owners };
  }

  private async inspect(repository: RepositoryPort, fresh = false) {
    const root = repository.git.root;
    if (!fresh) {
      const cached = this.inspections.get(root);
      if (cached && cached.expires > (this.options.now ?? Date.now)()) return cached.snapshot;
    }
    const existing = this.inspecting.get(root);
    if (existing) return await existing;
    const pending = repository.read().then(snapshot => {
      if (!this.disposed) {
        this.inspections.delete(root);
        this.inspections.set(root, { snapshot, expires: (this.options.now ?? Date.now)() + 5_000 });
        if (this.inspections.size > 32) this.inspections.delete(this.inspections.keys().next().value!);
      }
      return snapshot;
    }).finally(() => { if (this.inspecting.get(root) === pending) this.inspecting.delete(root); });
    this.inspecting.set(root, pending);
    return await pending;
  }

  private cachedRead(projectId: string) {
    const cached = this.completedReads.get(projectId);
    if (cached && cached.expires > (this.options.now ?? Date.now)()) return cached.data;
    this.completedReads.delete(projectId);
    return null;
  }

  async read(projectId: string, preferCached = false): Promise<WorkingTreeRead> {
    if (this.disposed) throw new Error("Working tree is reloading.");
    const cached = preferCached ? this.cachedRead(projectId) : null;
    if (cached) return { ...cached, cacheHit: true };
    const existing = this.reads.get(projectId);
    if (existing) return await existing;
    const generation = this.cacheGeneration;
    const pending = this.run(async () => {
      const { roots, errors } = await this.roots(projectId);
      const result: WorkingTreeRead = { repositories: [], errors };
      for (const root of roots) {
        try {
          const snapshot = await this.options.transitions.read(root.repository.git.root, async () => (
            await this.attachClaims(await this.inspect(root.repository, true), root.repository.git)
          ));
          result.repositories.push({ ...snapshot, rootId: root.id, label: root.name });
        } catch {
          this.log({ source: "GIT", subject: `working-tree scan root ${root.id}`, status: "failed" });
          result.errors.push({ rootId: root.id, message: "Unable to inspect this repository. Retry after checking Git access." });
        }
      }
      if (!this.disposed && generation === this.cacheGeneration && !result.errors.length) {
        const now = (this.options.now ?? Date.now)();
        for (const [id, cached] of this.completedReads) if (cached.expires <= now) this.completedReads.delete(id);
        this.completedReads.delete(projectId);
        this.completedReads.set(projectId, { data: result, expires: now + 300_000 });
        if (this.completedReads.size > 32) this.completedReads.delete(this.completedReads.keys().next().value!);
      }
      return result;
    });
    this.reads.set(projectId, pending);
    try { return await pending; }
    finally { if (this.reads.get(projectId) === pending) this.reads.delete(projectId); }
  }

  async summary(projectId: string): Promise<WorkingTreeSummary> {
    if (this.disposed) throw new Error("Working tree is reloading.");
    const existing = this.summaries.get(projectId);
    if (existing) return await existing;
    const pending = this.run(async () => {
      const { roots, errors } = await this.roots(projectId);
      const result: WorkingTreeSummary = { repositories: [], errors };
      for (const root of roots) {
        try {
          const unclaimed = await this.options.transitions.read(root.repository.git.root, async () => {
            const [paths, claims] = await Promise.all([
              root.repository.summary(), this.claims(root.repository.git),
            ]);
            const claimed = new GitArcPathSet(claims.flatMap(claim => getGitArcLiveClaimPaths(claim)));
            return paths.filter(path => !claimed.overlaps(path)).length;
          });
          result.repositories.push({ rootId: root.id, label: root.name, dirty: unclaimed > 0, unclaimed });
        } catch {
          this.log({ source: "GIT", subject: `working-tree summary root ${root.id}`, status: "failed" });
          result.errors.push({ rootId: root.id, message: "Unable to inspect this repository. Retry after checking Git access." });
        }
      }
      return result;
    });
    this.summaries.set(projectId, pending);
    try { return await pending; }
    finally { if (this.summaries.get(projectId) === pending) this.summaries.delete(projectId); }
  }

  private async root(projectId: string, rootId: string) {
    const { roots, errors } = await this.roots(projectId);
    const failure = errors.find(error => error.rootId === rootId);
    if (failure) throw new Error(failure.message);
    const root = roots.find(root => root.id === rootId);
    if (!root) throw new Error("Git root is not part of the selected project.");
    return root.repository;
  }

  private async file(request: WorkingTreeFileRequest, preview: boolean) {
    return await this.run(async () => {
      const repository = await this.root(request.projectId, request.rootId);
      return await this.options.transitions.read(repository.git.root, async () => {
        const retained = this.cachedRead(request.projectId)?.repositories.find(root => root.cwd === repository.git.root
          && root.files.some(file => file.path === request.path && file.identity === request.identity));
        let snapshot = retained ?? await this.inspect(repository);
        let file = snapshot.files.find(file => file.path === request.path && file.identity === request.identity);
        if (!file) {
          snapshot = await this.inspect(repository, true);
          file = snapshot.files.find(file => file.path === request.path && file.identity === request.identity);
        }
        if (!file) throw new Error("File changed. Refresh its diff.");
        return preview ? await repository.preview(file) : await repository.diff(snapshot, file);
      });
    });
  }

  async diff(request: WorkingTreeFileRequest) {
    const result = await this.file(request, false);
    if (!("patch" in result)) throw new Error("Invalid diff result.");
    return result;
  }

  async preview(request: WorkingTreeFileRequest) {
    const result = await this.file(request, true);
    if (!("encoding" in result)) throw new Error("Invalid preview result.");
    return result;
  }

  /** A commit or amend in a pinned submodule also bumps its pin in the folder registering it, once this lease ends. */
  async mutate(request: WorkingTreeMutation) {
    return await this.run(async () => {
      const repository = await this.root(request.projectId, request.rootId);
      const result = await this.options.transitions.run(repository.git.root, async () => {
        try {
          const snapshot = await this.attachClaims(await repository.read(), repository.git);
          const verifyClaims = async () => {
            const claims = await this.indexedClaims(repository.git);
            for (const selection of request.selections) {
              const file = snapshot.files.find(file => file.path === selection.path);
              if (!file) throw new Error("Selected file no longer exists.");
              if (claims.some(({ paths }) => claimsFile(paths, file))) throw new Error("Claimed files are inspect-only. Open their owning thread.");
            }
          };
          await verifyClaims();
          const result = await repository.mutate(snapshot, request, verifyClaims);
          if (result.status === "incomplete") {
            this.log({ source: "GIT", subject: "working-tree mutation", status: "degraded", detail: "incomplete; stash or worktree state needs inspection" });
          }
          return result;
        } finally {
          this.inspections.delete(repository.git.root);
          // A multi-root read admitted before this mutation must not republish its old snapshot.
          this.cacheGeneration = {};
          for (const [id, cached] of this.completedReads) {
            if (cached.data.repositories.some(root => root.cwd === repository.git.root)) this.completedReads.delete(id);
          }
        }
      });
      if (!result.commit) return result;
      const records = await new WorkbenchNestedRootLanding(this.options.transitions).recordHeadMoves([repository.git.root]);
      const failures = [...records.values()].flatMap(({ failure }) => failure ? [failure] : []);
      if (records.size) {
        // The bump moved other repositories this controller may have cached.
        this.inspections.clear();
        this.completedReads.clear();
        this.cacheGeneration = {};
      }
      return failures.length ? { ...result, warnings: [...result.warnings, ...failures] } : result;
    });
  }
}
