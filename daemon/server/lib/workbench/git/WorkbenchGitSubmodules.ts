/*
 * Exports:
 * - SubmodulePlace: one submodule's folder in its containing checkout, absolute and checkout-relative.
 * - resolveSubmoduleUrl: a `.gitmodules` URL, relative ones resolved against the containing checkout's origin as Git does.
 * - default WorkbenchGitSubmodules: one containing checkout's submodules as `wb git submodule` and device copies change
 *   them: places new ones, fills them from a URL, a local folder or another daemon's streamed copy (staged beside Git's
 *   own data, so no reader meets a half-made repository), registers them in `.gitmodules` with their keep mode,
 *   populates registered ones at their pins, says what removing one would lose and removes it with its checkout and
 *   Git data, and moves patch-mode ones onto their baseline branch.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { GitPeerCloneManifest } from "workbench-shared/workbench/git/git-peer-contracts";
import { resolveGitDirectory } from "../../git";
import { readGitSubmodules, type GitSubmodule } from "../../git-config-text";
import { comparablePath, isPathInside } from "../../comparable-path";
import GitArcRegistry from "./GitArcRegistry";
import gitRepositoryFacts from "./git-repository-facts";
import { findDerivedBaseline, PATCH_BASELINE_BRANCH } from "./git-patch-baseline";
import { GITLINK_MODE } from "./GitTreeObjects";
import WorkbenchGitPeerClone from "./WorkbenchGitPeerClone";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const NETWORK_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

export interface SubmodulePlace {
  absolute: string;
  /** Checkout-relative, forward slashes; also the submodule's name. */
  path: string;
}

export function resolveSubmoduleUrl(url: string, origin: string | null) {
  if (!/^\.\.?\//u.test(url)) return url;
  if (!origin) throw new Error(`${url} is relative, but this checkout has no origin to resolve it against.`);
  if (origin.includes("://")) return new URL(url, origin.endsWith("/") ? origin : `${origin}/`).href;
  const scp = /^([^/@:\s]+@)?([^/:\s]+):(.*)$/u.exec(origin);
  if (scp && !/^[A-Za-z]$/u.test(scp[2]!)) return `${scp[1] ?? ""}${scp[2]}:${path.posix.join(scp[3]!, url)}`;
  return path.resolve(origin, url);
}

function contained(relative: string) {
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export default class WorkbenchGitSubmodules {
  private constructor(readonly checkout: WorkbenchGitRepository) {}

  /** The submodules of the checkout holding `cwd`. */
  static async open(cwd: string) {
    return new WorkbenchGitSubmodules(await WorkbenchGitRepository.open(cwd));
  }

  get gitmodules() {
    return path.join(this.checkout.root, ".gitmodules");
  }

  /** `rawPath` from `cwd` as a path inside this checkout. */
  place(cwd: string, rawPath: string): SubmodulePlace {
    const absolute = path.resolve(cwd, rawPath);
    const relative = path.relative(this.checkout.root, absolute).replace(/\\/gu, "/");
    if (!contained(relative)) throw new Error(`${rawPath} is not inside ${this.checkout.root}.`);
    return { absolute, path: relative };
  }

  /** The registered submodule at `rawPath`. */
  async find(cwd: string, rawPath: string) {
    const place = this.place(cwd, rawPath);
    const submodule = (await readGitSubmodules(this.checkout.root)).find(candidate => candidate.path === place.path);
    if (!submodule) throw new Error(`${place.path} is not a submodule of ${path.basename(this.checkout.root)}.`);
    return { place, submodule };
  }

  /** Every registered submodule, or the ones at `rawPaths`. */
  async select(cwd: string, rawPaths: readonly string[]) {
    if (rawPaths.length) return await Promise.all(rawPaths.map(async rawPath => await this.find(cwd, rawPath)));
    return (await readGitSubmodules(this.checkout.root)).map(submodule => ({ submodule, place: this.place(this.checkout.root, submodule.path) }));
  }

  /** The submodules of the checkout that would hold `absolute`, found from its nearest existing folder. */
  static async containing(absolute: string) {
    let folder = path.dirname(path.resolve(absolute));
    while (!(await fs.stat(folder).catch(() => null))?.isDirectory() && path.dirname(folder) !== folder) folder = path.dirname(folder);
    return await WorkbenchGitSubmodules.open(folder);
  }

  /** Where a new submodule goes: unregistered, outside every registered one, and absent or an empty folder. */
  async placeNew(cwd: string, rawPath: string) {
    const place = this.place(cwd, rawPath);
    const clash = (await readGitSubmodules(this.checkout.root)).find(({ path: other }) =>
      other === place.path || place.path.startsWith(`${other}/`) || other.startsWith(`${place.path}/`));
    if (clash) throw new Error(`${place.path} overlaps submodule ${clash.path}.`);
    await assertEmpty(place);
    if ((await this.checkout.run(["ls-files", "-z", "--", place.path])).length) throw new Error(`${place.path} holds tracked files.`);
    return place;
  }

  /** `absolute` as a folder a copy fills: inside this checkout, and absent or empty. */
  async emptyPlace(absolute: string) {
    const place = this.place(this.checkout.root, absolute);
    await assertEmpty(place);
    return place;
  }

  /** Fills `place` from a clone bundle another daemon streams, the way device copies land; resolves its HEAD. */
  async receive(place: SubmodulePlace, manifest: GitPeerCloneManifest, body: Readable, signal: AbortSignal) {
    return (await this.staged(place, async (staging) => await WorkbenchGitPeerClone.populate(staging, manifest, body, signal))).head;
  }

  /** A checkout-relative path for a patch file, which must sit outside every submodule. */
  async patchPath(cwd: string, rawPath: string, submodulePath: string) {
    const place = this.place(cwd, rawPath);
    const inside = [submodulePath, ...(await readGitSubmodules(this.checkout.root)).map(({ path: other }) => other)]
      .find(other => place.path === other || place.path.startsWith(`${other}/`));
    if (inside) throw new Error(`The patch file must sit outside submodule ${inside}.`);
    return place.path;
  }

  /** Clones `url` into `place`, checking out `branch` (or tag) when given; resolves the commit it checked out. */
  async cloneUrl(place: SubmodulePlace, url: string, branch: string | null, signal: AbortSignal) {
    return (await this.staged(place, async (staging) => {
      await this.checkout.run(["clone", "--quiet", "--", url, staging], NETWORK_ENV, signal);
      if (branch) await new WorkbenchGitRepository(staging).run(["checkout", "--quiet", branch]);
    })).head;
  }

  /**
   * Copies the checkout at `source` on this daemon into `place` the way device copies travel, so the copy keeps its
   * project identity: its network origin, else its portable identity, which an origin-less source gains first
   * (`identified` names it then, for rediscovery). `url` is the origin to register, if any.
   */
  async copyLocal(place: SubmodulePlace, source: string, branch: string | null, signal: AbortSignal) {
    const sender = await WorkbenchGitRepository.open(source);
    if (comparablePath(sender.root) !== comparablePath(source)) throw new Error(`${source} is not a Git checkout's root.`);
    const { head, value } = await this.staged(place, async (staging) => {
      const copied = await WorkbenchGitPeerClone.copyLocal(sender, staging, signal);
      if (branch) await new WorkbenchGitRepository(staging).run(["checkout", "--quiet", branch]);
      return copied;
    });
    return { head, url: value.manifest.origin, identified: value.identified ? sender.root : null };
  }

  /** Clones a registered, unpopulated submodule from its URL at `pin`, on its default branch when that branch holds it. */
  async populate(place: SubmodulePlace, submodule: GitSubmodule, pin: string, signal: AbortSignal) {
    if (!submodule.url) throw new Error(`${submodule.name} names no url to clone.`);
    const origin = (await this.checkout.run(["remote", "get-url", "origin"]).catch(() => "")).trim() || null;
    const url = resolveSubmoduleUrl(submodule.url, origin);
    return (await this.staged(place, async (staging) => {
      await this.checkout.run(["clone", "--quiet", "--no-checkout", "--", url, staging], NETWORK_ENV, signal);
      const clone = new WorkbenchGitRepository(staging);
      if (!await clone.succeeds(["cat-file", "-e", `${pin}^{commit}`])) {
        throw new Error(`${url} does not hold ${submodule.name}'s pin ${pin.slice(0, 12)}; push it there first.`);
      }
      const branch = await clone.symbolicHead();
      if (!branch || await clone.readRef(branch) !== pin) await clone.run(["update-ref", "--no-deref", "HEAD", pin]);
      await clone.run(["reset", "--quiet", "--hard", "--no-recurse-submodules"]);
    })).head;
  }

  /** The pin this checkout's HEAD records for `submodule`; null when HEAD records none yet. */
  async recordedPin(submodule: GitSubmodule) {
    const head = await this.checkout.headOrNull();
    const entry = head ? (await this.checkout.readTreeEntries(head, [submodule.path])).get(submodule.path) : null;
    return entry?.mode === GITLINK_MODE ? entry.id : null;
  }

  /** Registers `place` in `.gitmodules` under its path, with its keep mode. */
  async register(place: SubmodulePlace, keep: { url: string | null; floating: boolean; patch: string | null }) {
    const set = async (key: string, value: string) => await this.checkout.run(["config", "--file", this.gitmodules, `submodule.${place.path}.${key}`, value]);
    await set("path", place.path);
    if (keep.url) await set("url", keep.url);
    if (keep.floating) await set("ignore", "all");
    if (keep.patch) await set("workbench-patch", keep.patch);
  }

  /** What removing `submodule` would lose, or null; an unpopulated one loses nothing. */
  async removalLoss(place: SubmodulePlace, submodule: GitSubmodule) {
    const nested = await populated(place);
    if (!nested) return null;
    if ((await nested.run(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])).trim()) {
      return `${submodule.name} has uncommitted changes`;
    }
    if (await new GitArcRegistry(nested).holdsWork()) return `threads hold Workbench arc work in ${submodule.name}`;
    if (submodule.patch) {
      const head = await nested.headOrNull();
      const derived = head ? await findDerivedBaseline(nested, head) : null;
      const unrecorded = derived?.unrecorded.length ?? 0;
      return unrecorded ? `${submodule.name} has ${commits(unrecorded)} its patch does not record yet` : null;
    }
    const unpushed = Number((await nested.run(["rev-list", "--count", "--branches", "--not", "--remotes"])).trim());
    return unpushed ? `${submodule.name} has ${commits(unpushed)} no remote holds; push them first` : null;
  }

  /**
   * Removes `submodule`'s checkout, its Git data (absorbed into this checkout's or not), its `.gitmodules` section
   * (the file too once empty) and its local config section. Check `removalLoss` first.
   */
  async remove(place: SubmodulePlace, submodule: GitSubmodule) {
    const { commonDirectory } = await gitRepositoryFacts(this.checkout.root);
    const absorbed = [path.join(commonDirectory, "modules", ...submodule.name.split("/"))];
    const gitDirectory = await resolveGitDirectory(place.absolute);
    if (gitDirectory && isPathInside(gitDirectory, path.join(commonDirectory, "modules"))) absorbed.push(gitDirectory);
    await fs.rm(place.absolute, { recursive: true, force: true });
    for (const directory of absorbed) await fs.rm(directory, { recursive: true, force: true });
    await this.checkout.run(["config", "--file", this.gitmodules, "--remove-section", `submodule.${submodule.name}`]);
    if (!(await fs.readFile(this.gitmodules, "utf8")).trim()) await fs.rm(this.gitmodules, { force: true });
    await this.checkout.run(["config", "--remove-section", `submodule.${submodule.name}`]).catch(() => undefined);
  }

  /** Puts a patch-mode submodule's HEAD on its baseline branch where it stands; refuses when that branch is elsewhere. */
  static async onBaselineBranch(nested: WorkbenchGitRepository) {
    const ref = `refs/heads/${PATCH_BASELINE_BRANCH}`;
    if (await nested.symbolicHead() === ref) return;
    const head = await nested.currentHead();
    const existing = await nested.readRef(ref);
    if (existing && existing !== head) throw new Error(`${PATCH_BASELINE_BRANCH} already points elsewhere; check it out first.`);
    if (!existing) await nested.run(["branch", PATCH_BASELINE_BRANCH, head]);
    await nested.run(["symbolic-ref", "HEAD", ref]);
  }

  /** Fills a staging folder beside this checkout's Git data, then moves it into `place`; resolves its HEAD and `fill`'s value. */
  private async staged<Value>(place: SubmodulePlace, fill: (staging: string) => Promise<Value>) {
    const { gitDirectory } = await gitRepositoryFacts(this.checkout.root);
    const staging = path.join(gitDirectory, "workbench-submodules", randomUUID());
    await fs.mkdir(path.dirname(staging), { recursive: true });
    let value: Value;
    try {
      value = await fill(staging);
      await fs.mkdir(path.dirname(place.absolute), { recursive: true });
      // A checkout leaves an empty folder where a submodule goes.
      await fs.rmdir(place.absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await fs.rename(staging, place.absolute);
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
    return { head: (await new WorkbenchGitRepository(place.absolute).run(["rev-parse", "HEAD"])).trim(), value };
  }
}

function commits(count: number) {
  return `${count} ${count === 1 ? "commit" : "commits"}`;
}

async function assertEmpty(place: SubmodulePlace) {
  const entries = await fs.readdir(place.absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    if (error.code === "ENOTDIR") throw new Error(`${place.path} is a file.`);
    throw error;
  });
  if (entries.length) throw new Error(`${place.path} already holds files.`);
}

/** The submodule's own repository, or null while its folder holds none. */
async function populated(place: SubmodulePlace) {
  if (!await resolveGitDirectory(place.absolute)) return null;
  return new WorkbenchGitRepository(place.absolute);
}
