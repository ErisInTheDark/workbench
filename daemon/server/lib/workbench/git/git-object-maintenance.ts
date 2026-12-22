/*
 * Exports:
 * - GitObjectMaintenanceOptions: injected clock and sweep batch size.
 * - enableGitObjectMaintenance: opt the daemon into maintenance after Git arc writes, restarting the quiet window; tests
 *   leave it off.
 * - startGitObjectMaintenance: once enabled and past the quiet window, queue due maintenance for a repository without
 *   waiting for it; returns the queued run, or null when skipped.
 * - maintainGitObjectsIfDue: when due, one repository at a time daemon-wide in background Git priority, pack a batch of
 *   loose objects into a sweep pack, and once none are left keep what only Workbench state names in `.keep` packs and
 *   retire expired sweep packs and consolidated keep packs keeping only what Git or Workbench state still names; never
 *   rejects, failures log and retry when next due.
 * Workbench's Git commands never start Git's auto gc or maintenance; this owns object lifetime in every arc root. Git's
 * own gc, whoever starts it, cannot see arc state's gitlinks, so keep packs are what keeps it from deleting their objects.
 * Loose objects cost a file open each to read, so every walk through them crawls; packing first means each is read once
 * and every later walk reads packs.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";

import { comparablePath } from "../../comparable-path";
import GitObjectReadSession from "./GitObjectReadSession";
import GitPackIndex from "./GitPackIndex";
import { gitProcesses } from "./GitProcessHost";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import gitRepositoryFacts from "./git-repository-facts";
import WorktreeSnapshotIndex from "./worktree-snapshot-index";
import { GIT_ARC_GITLINK_ROOT_REFS, GIT_ARC_LEGACY_ARCHIVE_REF } from "./arc-state/git-arc-state-paths";

/** Its mtime is when the repository is next due, so cadence survives reloads and restarts. */
const STAMP_FILE = "workbench-object-maintenance";
const CORRUPT_DIRECTORY = "workbench-corrupt-objects";
const SWEEP_PACK_PREFIX = "workbench-sweep";
const KEEP_PACK_PREFIX = "workbench-keep";
const MAINTENANCE_INTERVAL_MS = 60 * 60_000;
/** Startup and scoped reloads already flood Git; maintenance waits until they settle. */
const QUIET_AFTER_LOAD_MS = 10 * 60_000;
/** Matches resolved snapshot expiry; objects any in-flight operation writes stay far younger. */
const PROJECT_GRACE_MS = 24 * 60 * 60_000;
/** Machine snapshots hold whole files from the machine, so their garbage leaves sooner. */
const MACHINE_GRACE_MS = 60 * 60_000;
/** How long a cutover keeps legacy Git arc storage recoverable. */
const LEGACY_ARCHIVE_LIFETIME_MS = 3 * 24 * 60 * 60_000;
/**
 * Loose objects packed per run, at about 1.2ms each: a minute of one background Git process. Each run first stats every
 * loose object, so small batches cannot outpace a busy repository's backlog.
 */
const SWEEP_BATCH = 50_000;
/** While a backlog drains, each batch waits at least this multiple of its own runtime before the next. */
const DRAIN_COOLDOWN_FACTOR = 2;
/** Git's own gc.autoPackLimit: past it, small packs merge geometrically and large ones are never rewritten. */
const PACK_LIMIT = 50;
const PACK_SIDE_FILES = [".pack", ".rev", ".bitmap", ".mtimes", ".promisor", ".keep"] as const;
const FAN_OUT = /^[0-9a-f]{2}$/u;
const TEMPORARY_OBJECT = /^tmp_obj_/u;
const TEMPORARY_PACK = /^tmp_(pack|idx)_/u;

export interface GitObjectMaintenanceOptions {
  now?: number;
  sweepBatch?: number;
}

interface LooseObject { id: string; file: string; mtimeMs: number }
interface WorkbenchPack { base: string; kept: boolean; mtimeMs: number }

/** Null until a daemon generation opts in. */
let quietUntil: number | null = null;
/** Completed runs are reported only once opted in; failures always are. */
let report: ProcessLogPort | null = null;
let runner: Promise<void> = Promise.resolve();
const queued = new Map<string, Promise<void>>();

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

async function readdirOrEmpty(directory: string) {
  try {
    return await fs.readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function mtimeOrNull(file: string) {
  try {
    return (await fs.stat(file)).mtimeMs;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * Object and pack files are read-only, which Windows refuses to unlink until the attribute is cleared. False when the
 * file is held open elsewhere; a later run retries.
 */
async function removeFile(file: string) {
  try {
    await fs.unlink(file);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return true;
    if (code !== "EPERM" && code !== "EBUSY") throw error;
  }
  try {
    await fs.chmod(file, 0o666);
    await fs.unlink(file);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return true;
    if (code === "EPERM" || code === "EBUSY") return false;
    throw error;
  }
}

async function setNextDue(commonDir: string, at: number) {
  const stamp = path.join(commonDir, STAMP_FILE);
  await fs.writeFile(stamp, "");
  await fs.utimes(stamp, at / 1000, at / 1000);
}

/** Claiming pushes the due time an interval out, so a run that dies mid-way is retried then rather than at once. */
async function claimDueRun(commonDir: string, now: number) {
  const due = await mtimeOrNull(path.join(commonDir, STAMP_FILE));
  if (due !== null && now < due) return false;
  await setNextDue(commonDir, now + MAINTENANCE_INTERVAL_MS);
  return true;
}

/** Loose objects oldest first, after removing temporaries and pack leftovers abandoned past the grace. */
async function listLoose(objectsDir: string, staleBefore: number) {
  const objects: LooseObject[] = [];
  for (const fanOut of (await readdirOrEmpty(objectsDir)).filter(name => FAN_OUT.test(name))) {
    const directory = path.join(objectsDir, fanOut);
    await Promise.all((await readdirOrEmpty(directory)).map(async name => {
      const file = path.join(directory, name);
      const mtimeMs = await mtimeOrNull(file);
      if (mtimeMs === null) return;
      if (TEMPORARY_OBJECT.test(name)) {
        if (mtimeMs < staleBefore) await removeFile(file);
      } else if (/^[0-9a-f]+$/u.test(name)) {
        objects.push({ id: fanOut + name, file, mtimeMs });
      }
    }));
  }
  const packDir = path.join(objectsDir, "pack");
  const entries = await readdirOrEmpty(packDir);
  const indexed = new Set(entries.filter(name => name.endsWith(".idx")).map(name => name.slice(0, -".idx".length)));
  for (const name of entries) {
    // A Workbench pack whose index went first but whose data was held open when it was removed.
    const ours = name.startsWith(`${SWEEP_PACK_PREFIX}-`) || name.startsWith(`${KEEP_PACK_PREFIX}-`);
    const orphan = ours && name.endsWith(".pack") && !indexed.has(name.slice(0, -".pack".length));
    if (!orphan && !TEMPORARY_PACK.test(name)) continue;
    const file = path.join(packDir, name);
    const mtimeMs = await mtimeOrNull(file);
    if (mtimeMs === null || mtimeMs >= staleBefore) continue;
    if (orphan) await removePack(file.slice(0, -".pack".length));
    else await removeFile(file);
  }
  return objects.sort((left, right) => left.mtimeMs - right.mtimeMs);
}

function objectIds(text: string, idLength: number) {
  return text.match(new RegExp(`\\b[0-9a-f]{${idLength}}\\b`, "gu")) ?? [];
}

/**
 * Everything that must survive besides what `--all --reflog --indexed-objects` already reaches: every worktree's own
 * `refs/worktree/*` (Git's reachability ignores other worktrees' ones), every commit the arc state tree gitlinks, and
 * every object ID Workbench state names in text:
 * blob-valued state refs such as the arc registry and commit rewrite map, and message lineage of Workbench commits.
 * Anything merely shaped like an ID counts, so a new state format cannot fall outside it.
 */
async function worktreeGitDirs(commonDir: string) {
  const linked = await readdirOrEmpty(path.join(commonDir, "worktrees"));
  return [commonDir, ...linked.map(name => path.join(commonDir, "worktrees", name))];
}

/** Each worktree's cutover recovery archive past its lifetime loses its ref, so later sweeps collect legacy storage. */
async function expireLegacyArchives(repository: WorkbenchGitRepository, commonDir: string, now: number) {
  for (const gitDir of await worktreeGitDirs(commonDir)) {
    const listing = await repository.run([
      `--git-dir=${gitDir}`, "for-each-ref", "--format=%(objectname) %(committerdate:unix)", GIT_ARC_LEGACY_ARCHIVE_REF,
    ]);
    const [id, seconds] = listing.trim().split(" ");
    if (!id || Number(seconds) * 1000 > now - LEGACY_ARCHIVE_LIFETIME_MS) continue;
    await repository.run([`--git-dir=${gitDir}`, "update-ref", "-d", GIT_ARC_LEGACY_ARCHIVE_REF, id]);
  }
}

async function namedRoots(repository: WorkbenchGitRepository, commonDir: string, idLength: number) {
  const gitDirs = await worktreeGitDirs(commonDir);
  const listings = await Promise.all(gitDirs.map(async gitDir => (
    await repository.run([`--git-dir=${gitDir}`, "for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", "refs/worktree/", "refs/workbench/"])
  )));
  const tips = new Map<string, string>();
  const gitlinkHolders = new Set<string>();
  for (const line of listings.join("\n").split(/\r?\n/u)) {
    const [id, type, ref] = line.trim().split(" ");
    if (!id || !type) continue;
    tips.set(id, type);
    if (type === "commit" && ref && GIT_ARC_GITLINK_ROOT_REFS.includes(ref)) gitlinkHolders.add(id);
  }
  // Arc state names checkpoints, proposals and stack tips by gitlink, which Git's reachability never follows.
  const linked = new Set<string>();
  for (const holder of gitlinkHolders) {
    for (const line of (await repository.run(["ls-tree", "-r", holder])).split(/\r?\n/u)) {
      const [mode, type, id] = line.split(/\s+/u);
      if (mode === "160000" && type === "commit" && id && !tips.has(id)) linked.add(id);
    }
  }
  // A gitlinked commit already gone can be neither kept nor walked; every walk below would fail on it.
  const linkedIds = [...linked];
  const linkedFound = await readObjects(repository, linkedIds, "info");
  linkedIds.forEach((id, index) => { if (linkedFound[index]) tips.set(id, "commit"); });
  const lost = linkedIds.length - linkedFound.filter(Boolean).length;
  if (lost) {
    (report ?? logProcess)({
      source: "GIT", subject: `${path.basename(repository.root)} object maintenance`, status: "warning",
      detail: `${lost} commits Git arc state gitlinks are missing`,
    });
  }
  const ofType = (type: string) => [...tips].filter(([, tipType]) => tipType === type).map(([id]) => id);
  const blobs = ofType("blob");
  const commits = ofType("commit");
  const named = new Set<string>();
  const states = await readObjects(repository, blobs, "contents");
  for (const state of states) for (const id of objectIds(state?.contents?.toString("utf8") ?? "", idLength)) named.add(id);
  if (commits.length) {
    // Message lineage can run to hundreds of megabytes; ids are read from each complete line as it streams.
    let partial = "";
    const scan = (text: string) => { for (const id of objectIds(text, idLength)) named.add(id); };
    await repository.readTextWithInput(["log", "--format=%B", "--stdin"], `${commits.join("\n")}\n`, text => {
      const lines = partial + text;
      const end = lines.lastIndexOf("\n") + 1;
      scan(lines.slice(0, end));
      partial = lines.slice(end);
    });
    scan(partial);
  }
  for (const id of tips.keys()) named.delete(id);
  const candidates = [...named];
  const found = await readObjects(repository, candidates, "info");
  return [...tips.keys(), ...candidates.filter((_, index) => found[index])];
}

/** Read in a scope of their own, so pack files they open are closed again before anything here deletes packs. */
async function readObjects(repository: WorkbenchGitRepository, ids: string[], mode: "contents" | "info") {
  if (!ids.length) return [];
  return await GitObjectReadSession.detached(async () => await GitObjectReadSession.read(repository.root, ids, mode));
}

async function reachableObjects(repository: WorkbenchGitRepository, roots: readonly string[]) {
  const output = await repository.runWithInput(
    ["rev-list", "--objects", "--no-object-names", "--all", "--reflog", "--indexed-objects", "--stdin"],
    roots.length ? `${roots.join("\n")}\n` : "",
  );
  return new Set(output.split(/\r?\n/u).map(line => line.trim()).filter(Boolean));
}

/** An unreadable loose object reads as missing; such files are set aside so they cannot block every later sweep. */
async function quarantineCorrupt(repository: WorkbenchGitRepository, commonDir: string, objects: readonly LooseObject[]) {
  const found = await readObjects(repository, objects.map(object => object.id), "info");
  const quarantined = objects.filter((_, index) => !found[index]);
  if (!quarantined.length) return [];
  const directory = path.join(commonDir, CORRUPT_DIRECTORY);
  await fs.mkdir(directory, { recursive: true });
  for (const object of quarantined) await fs.rename(object.file, path.join(directory, object.id));
  (report ?? logProcess)({
    source: "GIT", subject: `${path.basename(repository.root)} object maintenance`, status: "warning",
    detail: `set aside ${quarantined.length} unreadable loose objects in ${directory}`,
  });
  return quarantined;
}

/** Moves loose objects into a sweep pack; the loose copies go only once the pack holds them. */
async function sweep(repository: WorkbenchGitRepository, commonDir: string, packDir: string, batch: readonly LooseObject[]) {
  const pack = async (objects: readonly LooseObject[]) => {
    // No delta search: sweep packs only hold objects until expiry, which delta-packs the keepers.
    await repository.runWithInput(["pack-objects", "-q", "--window=0", path.join(packDir, SWEEP_PACK_PREFIX)], `${objects.map(object => object.id).join("\n")}\n`);
  };
  let packed = batch;
  try {
    await pack(packed);
  } catch (error) {
    const quarantined = new Set(await quarantineCorrupt(repository, commonDir, batch));
    if (!quarantined.size) throw error;
    packed = batch.filter(object => !quarantined.has(object));
    if (packed.length) await pack(packed);
  }
  for (const object of packed) await removeFile(object.file);
  return packed.length;
}

/** Workbench's packs named `prefix`, by index; `kept` ones carry a `.keep` file. */
async function listWorkbenchPacks(packDir: string, prefix: string) {
  const packs: WorkbenchPack[] = [];
  for (const name of await readdirOrEmpty(packDir)) {
    if (!name.startsWith(`${prefix}-`) || !name.endsWith(".idx")) continue;
    const base = path.join(packDir, name.slice(0, -".idx".length));
    const mtimeMs = await mtimeOrNull(`${base}.pack`);
    if (mtimeMs !== null) packs.push({ base, kept: await mtimeOrNull(`${base}.keep`) !== null, mtimeMs });
  }
  return packs;
}

/** False when its index is held open elsewhere; a later run retries. */
async function removePack(base: string) {
  if (!await removeFile(`${base}.idx`)) return false;
  for (const extension of PACK_SIDE_FILES) await removeFile(`${base}${extension}`);
  return true;
}

async function packIds(packs: readonly WorkbenchPack[], idLength: number) {
  return (await Promise.all(packs.map(pack => GitPackIndex.listIds(`${pack.base}.idx`, idLength / 2)))).flat();
}

/** Objects Workbench roots reach that nothing Git's own gc keeps alive reaches. */
async function stateOnlyObjects(repository: WorkbenchGitRepository, roots: readonly string[]) {
  // Roots read from stdin stay interesting whatever `--not` precedes them.
  const output = await repository.runWithInput(
    ["rev-list", "--objects", "--no-object-names", "--not", "--all", "--reflog", "--indexed-objects", "--stdin"],
    roots.length ? `${roots.join("\n")}\n` : "",
  );
  return new Set(output.split(/\r?\n/u).map(line => line.trim()).filter(Boolean));
}

/** Packs `ids` into a fresh `.keep` pack; returns its base. */
async function writeKeepPack(repository: WorkbenchGitRepository, packDir: string, ids: readonly string[]) {
  const name = (await repository.runWithInput(["pack-objects", "-q", path.join(packDir, KEEP_PACK_PREFIX)], `${ids.join("\n")}\n`)).trim();
  const base = path.join(packDir, `${KEEP_PACK_PREFIX}-${name}`);
  await fs.writeFile(`${base}.keep`, "workbench arc state\n");
  // An identical earlier pack keeps its name and its age; this one counts as written now.
  const now = new Date();
  await fs.utimes(`${base}.pack`, now, now);
  return base;
}

/**
 * Git's own gc never follows gitlinks, so objects only Workbench state keeps alive look unreachable to it and go once
 * they seem two weeks old. They live in `.keep` packs, which Git's gc, repack and prune never touch: each run adds what
 * is missing, and once the oldest is past the grace one pack holding exactly what is still needed is written and the
 * others retire. Returns the ids now kept and the keep packs to retire.
 */
async function keepStateOnlyObjects(
  repository: WorkbenchGitRepository, packDir: string, packs: readonly WorkbenchPack[], roots: readonly string[], consolidate: boolean, idLength: number,
) {
  const needed = await stateOnlyObjects(repository, roots);
  if (consolidate) {
    const written = needed.size ? await writeKeepPack(repository, packDir, [...needed]) : null;
    return { kept: needed, retiring: packs.filter(pack => pack.base !== written) };
  }
  const held = new Set(await packIds(packs, idLength));
  const missing = [...needed].filter(id => !held.has(id));
  if (missing.length) await writeKeepPack(repository, packDir, missing);
  return { kept: needed, retiring: [] };
}

/**
 * Removes retiring Workbench packs, first packing what any root reaches that keep packs do not now hold. An object a
 * keep pack once held alone may since be reached by a branch, whose commit reused it. Younger sweep packs and loose
 * objects are roots too, as recent objects are for `git prune --expire`: whatever a recent object points at stays.
 */
async function retirePacks(
  repository: WorkbenchGitRepository, objectsDir: string, retiring: readonly WorkbenchPack[], younger: readonly WorkbenchPack[],
  staleBefore: number, roots: readonly string[], kept: ReadonlySet<string>, idLength: number,
) {
  const packDir = path.join(objectsDir, "pack");
  const recent = [
    ...await packIds(younger, idLength),
    ...(await listLoose(objectsDir, staleBefore)).map(object => object.id),
  ];
  const reachable = await reachableObjects(repository, [...roots, ...recent]);
  const keep = new Set((await packIds(retiring, idLength)).filter(id => reachable.has(id) && !kept.has(id)));
  if (keep.size) await repository.runWithInput(["pack-objects", "-q", path.join(packDir, "pack")], `${[...keep].join("\n")}\n`);
  let retired = 0;
  for (const pack of retiring) {
    // Git freshens a pack when it rewrites an object it holds: named again since it was listed.
    const mtimeMs = await mtimeOrNull(`${pack.base}.pack`);
    if (mtimeMs === null || mtimeMs > pack.mtimeMs) continue;
    if (await removePack(pack.base)) retired++;
  }
  return { retired, kept: keep.size };
}

/**
 * Once the loose backlog is drained: keeps state-only objects safe from Git's own gc, then retires expired sweep packs
 * and consolidated keep packs. Both walk every root, so a run with nothing newly swept, nothing expiring and keep packs
 * already current skips them.
 */
async function retireObjects(repository: WorkbenchGitRepository, commonDir: string, objectsDir: string, staleBefore: number, swept: boolean) {
  const packDir = path.join(objectsDir, "pack");
  // Sweep packs a user marked `.keep` are theirs and never expire.
  const sweepPacks = (await listWorkbenchPacks(packDir, SWEEP_PACK_PREFIX)).filter(pack => !pack.kept);
  const keepPacks = await listWorkbenchPacks(packDir, KEEP_PACK_PREFIX);
  const expiring = sweepPacks.filter(pack => pack.mtimeMs < staleBefore);
  const younger = sweepPacks.filter(pack => pack.mtimeMs >= staleBefore);
  const consolidate = keepPacks.some(pack => pack.mtimeMs < staleBefore);
  if (!swept && !expiring.length && !consolidate && keepPacks.length) return null;
  const { idLength } = await gitRepositoryFacts(repository.root);
  const roots = await namedRoots(repository, commonDir, idLength);
  const state = await keepStateOnlyObjects(repository, packDir, keepPacks, roots, consolidate, idLength);
  const retiring = [...expiring, ...state.retiring];
  const { retired, kept } = retiring.length
    ? await retirePacks(repository, objectsDir, retiring, younger, staleBefore, roots, state.kept, idLength)
    : { retired: 0, kept: 0 };
  return { consolidated: consolidate, retired, kept, stateOnly: state.kept.size };
}

/** Returns when the repository is next due: soon while a loose backlog drains, otherwise an interval out. */
async function maintain(repository: WorkbenchGitRepository, commonDir: string, now: number, sweepBatch: number) {
  const startedAt = performance.now();
  const objectsDir = path.join(commonDir, "objects");
  const staleBefore = now - (repository.machine ? MACHINE_GRACE_MS : PROJECT_GRACE_MS);
  await expireLegacyArchives(repository, commonDir, now);
  const loose = await listLoose(objectsDir, staleBefore);
  const batch = loose.slice(0, sweepBatch);
  const packed = batch.length ? await sweep(repository, commonDir, path.join(objectsDir, "pack"), batch) : 0;
  const drained = loose.length <= sweepBatch;
  const retired = drained ? await retireObjects(repository, commonDir, objectsDir, staleBefore, packed > 0) : null;
  const packs = (await readdirOrEmpty(path.join(objectsDir, "pack"))).filter(name => name.endsWith(".pack")).length;
  // Keep packs are excluded from geometric repacks, as from every Git repack.
  if (packs >= PACK_LIMIT) await repository.run(["repack", "--geometric=2", "-d", "-q"]);
  // Cached snapshot entries may name blobs just deleted; snapshots would otherwise fail once before re-hashing.
  if (retired?.retired || retired?.consolidated) await WorktreeSnapshotIndex.forgetAll(commonDir);
  const elapsedMs = performance.now() - startedAt;
  if (packed || retired?.retired || retired?.consolidated) {
    report?.({
      source: "GIT", subject: `${path.basename(repository.root)} object maintenance`, status: "ok", elapsedMs,
      detail: `packed ${packed} loose, ${loose.length - packed} left; retired ${retired?.retired ?? 0} packs, kept ${retired?.kept ?? 0} objects; `
        + `${retired?.stateOnly ?? "unchanged"} state-only objects in keep packs${retired?.consolidated ? ", consolidated" : ""}`,
    });
  }
  return drained ? now + MAINTENANCE_INTERVAL_MS : now + (1 + DRAIN_COOLDOWN_FACTOR) * elapsedMs;
}

export function maintainGitObjectsIfDue(root: string, options: GitObjectMaintenanceOptions = {}): Promise<void> {
  const now = options.now ?? Date.now();
  const sweepBatch = options.sweepBatch ?? SWEEP_BATCH;
  const fail = (error: unknown) => (report ?? logProcess)({ source: "GIT", subject: `${path.basename(root)} object maintenance`, status: "failed", error });
  return gitProcesses.background(async () => {
    const repository = new WorkbenchGitRepository(root);
    const commonDir = (await gitRepositoryFacts(root)).commonDirectory;
    const key = comparablePath(commonDir);
    let run = queued.get(key);
    if (!run) {
      run = runner.then(async () => {
        if (!await claimDueRun(commonDir, now)) return;
        report?.({ source: "GIT", subject: `${path.basename(root)} object maintenance`, status: "started" });
        await setNextDue(commonDir, await maintain(repository, commonDir, now, sweepBatch));
      }).catch(fail).finally(() => queued.delete(key));
      queued.set(key, run);
      runner = run;
    }
    await run;
  }).catch(fail);
}

/** Called by each daemon generation as it loads; the quiet window restarts with it, since reloads also flood Git. */
export function enableGitObjectMaintenance(log: ProcessLogPort, now = Date.now()) {
  report = log;
  quietUntil = now + QUIET_AFTER_LOAD_MS;
  log({ source: "GIT", subject: "object maintenance", status: "ready", detail: `quiet until ${new Date(quietUntil).toLocaleTimeString()}` });
}

export function startGitObjectMaintenance(root: string, now = Date.now()) {
  if (quietUntil === null || now < quietUntil) return null;
  return maintainGitObjectsIfDue(root, { now });
}
