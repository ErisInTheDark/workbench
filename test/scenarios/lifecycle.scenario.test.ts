/*
 * No exports. Copy the real daemon database into an isolated Workbench, boot it to migrate and check the app and daemon
 * work together, then boot it again without migrating and check them again. No provider turns. Real checkouts with
 * provider-keyed Git arc storage are copied beside it, so boot 1 rehearses their one-way conversion on the copies.
 */
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Database from "better-sqlite3";
import IsolatedWorkbench, { type IsolatedWorkbenchOptions } from "./IsolatedWorkbench";
import {
  captureThreadStateMigrationSource, isolateThreadStateMigrationSource, readDatabaseBackups,
} from "./thread-state-migration-fixture";
import {
  gitArcOwnerOracle, materializeGitArcRehearsal, planGitArcRehearsal, readGitArcStorage, rehearseMachineGitConversion,
  verifyGitArcConversion, type GitArcRehearsalRepository,
} from "./git-arc-storage-fixture";
import { LEGACY_GIT_ARC_AGENT_REFS } from "../../shared/workbench/git/git-arc-storage";
import type { WorkbenchProjectsPayload } from "../../shared/types";
import { workbenchDatabaseSchema } from "../../daemon/server/database/workbench-database-schema";
import resolveWorkbenchDataRoot from "../../shared/workbench-data-root";
import { readDaemonEndpoint } from "../../shared/process/workbench-daemon-endpoint";
import { WorkbenchDaemonEndpointSchema } from "../../shared/http/workbench-daemon-endpoint";
import { readServiceEndpoint } from "../../shared/process/workbench-service-endpoint";
import { WorkbenchDaemonIdentitySchema } from "../../shared/http/workbench-daemon-discovery";
import { presentationSchema } from "../../shared/state/workbench-presentation-schema";
import { ProjectDiscoverySettingsResultSchema } from "../../shared/workbench/project/project-discovery-settings";
import { formatWorkbenchDatabaseDiagnostic } from "../../shared/database/workbench-database-diagnostic";
import { normalizePathKey } from "../../daemon/server/lib/comparable-path";
import { setTimeout as delay } from "node:timers/promises";

type ScenarioProcessEvent = Parameters<NonNullable<IsolatedWorkbenchOptions["processEvent"]>>[0];

/** A migrating boot checkpoints, verifies and migrates the whole copied database before it reports ready. */
const MIGRATING_BOOT_READINESS_MS = 600_000;
const ROUTINE_REQUEST = /^(?:reader|writer) /u;

function reportLifecycleProcessEvent(event: ScenarioProcessEvent) {
  if (event.kind !== "diagnostic") return;
  if (event.diagnostic.source === "startup") {
    const status = event.diagnostic.phase === "pending"
      ? "pending"
      : `ok in ${Math.round(event.diagnostic.elapsedMs ?? 0)}ms`;
    process.stdout.write(`[scenario:startup] reload source baseline ${status}\n`);
    return;
  }
  // Slow ordinary requests while thousands of threads load are not migration evidence.
  if (ROUTINE_REQUEST.test(event.diagnostic.operation)) return;
  const line = formatWorkbenchDatabaseDiagnostic(event.diagnostic);
  if (event.diagnostic.level === "warn") process.stderr.write(`[scenario:database] ${line}\n`);
  else process.stdout.write(`[scenario:database] ${line}\n`);
}

/**
 * What a repeated conversion would change: the provider-keyed refs left behind and the registry's layout. Thread-keyed refs
 * and registry rows keep changing with ordinary arc work, such as reconciling accepted proposals.
 */
function arcStorage(storage: Awaited<ReturnType<typeof readGitArcStorage>>) {
  return {
    legacyRefs: storage.refs.filter(({ ref }) => ref.startsWith(`${LEGACY_GIT_ARC_AGENT_REFS}/`)),
    registryVersion: storage.registry === null ? null : (JSON.parse(storage.registry) as { version?: unknown }).version ?? null,
  };
}

const sameLocation = (left: string, right: string) => normalizePathKey(path.resolve(left)) === normalizePathKey(path.resolve(right));

/** Any gated Git work converts a checkout first; one working-tree read per project, all at once, reaches every checkout. */
async function convertThroughDaemon(runtime: IsolatedWorkbench, rehearsal: readonly GitArcRehearsalRepository[], signal: AbortSignal) {
  const projects = await runtime.waitForProjects(rehearsal.filter(({ parentCopy }) => !parentCopy).map(({ copy }) => copy), signal);
  await Promise.all(projects.filter(project => rehearsal.some(({ copy }) => sameLocation(copy, project.rootPath))).map(async project =>
    await runtime.workspace.daemon({ kind: "folder", location: { daemonId: runtime.daemonId, projectId: project.id } })
      .git.workingTree.read({ projectId: project.id, preferCached: false })));
  for (const repository of rehearsal) {
    runtime.markPhase(`waiting for ${repository.source} (copied to ${repository.copy}) to convert`);
    for (;;) {
      const { refs, registry } = await readGitArcStorage(repository.copy, signal);
      if (registry && (JSON.parse(registry) as { version?: unknown }).version === 2) break;
      // Refs naming objects the original lost cannot be copied, so a copy may hold nothing left to convert.
      if (!registry && !refs.some(({ ref }) => ref.startsWith(`${LEGACY_GIT_ARC_AGENT_REFS}/`))) break;
      await delay(500, undefined, { signal });
    }
  }
}

/** One conversion moves every ref of a checkout in one transaction; the largest real checkouts take minutes. */
const CONVERSION_PHASE_MS = 600_000;

/** Checks every copy against what its original held, with owners read from the database alone. */
async function verifyConversion(rehearsal: readonly GitArcRehearsalRepository[], databasePath: string, signal: AbortSignal) {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const owner = gitArcOwnerOracle(database);
    const cleaned = new Set(database.prepare("SELECT thread_id FROM workbench_thread_retention WHERE git_history_cleaned_at IS NOT NULL")
      .pluck().all() as string[]);
    const bound = database.prepare(`
      SELECT native_location FROM thread_turns WHERE thread_id = ?
      UNION SELECT native_location FROM workbench_pending_import_threads WHERE thread_id = ?
    `).pluck();
    const storage = new Map<string, ReturnType<typeof arcStorage>>();
    const owners: Array<{ cwd: string; threadId: string }> = [];
    const summary: Array<{ source: string; kept: number; moved: number; pruned: number }> = [];
    for (const repository of rehearsal) {
      const current = await readGitArcStorage(repository.copy, signal);
      summary.push({ source: repository.source, ...verifyGitArcConversion(repository, current, owner, cleaned) });
      storage.set(repository.copy, arcStorage(current));
      const entries = current.registry ? (JSON.parse(current.registry) as { entries: Array<{ threadId: string }> }).entries : [];
      // An owner bound at the checkout a nested worktree lives in works from that checkout, the worktree joining as an extra root.
      owners.push(...entries.map(({ threadId }) => ({
        cwd: repository.parentCopy && !(bound.all(threadId, threadId) as string[]).some(location => sameLocation(location, repository.copy))
          ? repository.parentCopy : repository.copy,
        threadId,
      })));
    }
    return { owners, storage, summary };
  } finally { database.close(); }
}

/** A native claim owner one thread admits must never count beside that thread for the same file and day. */
function assertNoDuplicateClaimOwners(databasePath: string) {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const duplicates = database.prepare(`
      WITH owners AS (
        SELECT native_thread_id AS native_id, MIN(thread_id) AS thread_id FROM thread_turns
        GROUP BY native_thread_id HAVING COUNT(DISTINCT thread_id) = 1
      )
      SELECT native.thread_id AS native_id, owners.thread_id, native.claimed_path, native.claimed_day
      FROM git_claim_thread_file_days native
      JOIN owners ON owners.native_id = native.thread_id
      JOIN git_claim_thread_file_days canonical ON canonical.thread_id = owners.thread_id
        AND canonical.project_id = native.project_id AND canonical.root_id = native.root_id
        AND canonical.claimed_path = native.claimed_path AND canonical.claimed_day = native.claimed_day
      WHERE native.thread_id NOT IN (SELECT id FROM workbench_threads)
      LIMIT 5
    `).all();
    assert.deepEqual(duplicates, [], "Claim stats must count each thread once per file and day");
  } finally { database.close(); }
}

test("a copy of the real database migrates once and the app can use it across two boots", {
  skip: process.env.WORKBENCH_LIFECYCLE_TEST_FILE !== "test/scenarios/lifecycle.scenario.test.ts",
  // Leave the outer twenty-one-minute runner budget room to retire children and clean up.
  timeout: 1_200_000,
}, async t => {
  const runtime = await IsolatedWorkbench.create(path.resolve(process.cwd(), ".."), t.signal, {
    codexIdentity: false,
    processEvent: reportLifecycleProcessEvent,
  });
  console.log(`migration fixture: ${runtime.root}`);
  const presentationDatabase = path.join(runtime.dataRootPath, "app", "presentation-state.sqlite3");
  const serverDatabase = path.join(runtime.dataRootPath, "daemon", "workbench.sqlite3");
  const browserStateId = randomUUID();
  const localPath = path.join(path.dirname(runtime.project), "fixture-local");
  let failed = false;
  let failure: unknown;
  try {
    runtime.markPhase("copying the real daemon database");
    let reportedAt = -Infinity;
    const captured = await captureThreadStateMigrationSource(
      path.join(resolveWorkbenchDataRoot(), "daemon", "workbench.sqlite3"), serverDatabase, {
        signal: t.signal,
        onProgress: ({ totalPages, remainingPages }) => {
          const now = performance.now();
          if (now - reportedAt < 5_000) return;
          reportedAt = now;
          runtime.markPhase(`database copy: ${totalPages - remainingPages}/${totalPages} pages`);
        },
      });
    runtime.markPhase("finding checkouts with provider-keyed Git arc storage");
    const rehearsalPlan = await planGitArcRehearsal(serverDatabase, t.signal);
    // No process may see the real filesystem addresses, so the copy is isolated before its first boot.
    runtime.markPhase("isolating the copied database paths");
    const { counts: capturedCounts, locations } = await isolateThreadStateMigrationSource(serverDatabase, runtime.root, t.signal);
    await fs.mkdir(locations.directory, { recursive: true });
    // Real checkouts are copied to where the isolated database says they live, so boot 1 converts copies, never originals.
    const rehearsal = await materializeGitArcRehearsal(rehearsalPlan, locations.locate, t.signal, label => runtime.markPhase(label));
    // Machines that already converted every checkout have nothing left to rehearse; the migration and app checks still run.
    if (!rehearsal.length) console.log("Git arc rehearsal: no real checkout still has provider-keyed arc storage");
    runtime.markPhase("converting copies of the machine Git dirs");
    const machine = await rehearseMachineGitConversion(path.join(resolveWorkbenchDataRoot(), "daemon", "machine-git"),
      runtime.root, serverDatabase, t.signal);
    console.log("machine Git conversion", machine.map(({ source, kept, moved, pruned }) => ({ source, kept, moved, pruned })));
    await fs.mkdir(localPath);
    await IsolatedWorkbench.command("git", ["init", "-q"], localPath, process.env, t.signal);
    await fs.writeFile(path.join(localPath, "local.txt"), "single folder without a remote\n");
    assert.deepEqual(await readDatabaseBackups(serverDatabase), [], "The fresh copy must start without checkpoints");

    const verifyApp = async (label: string) => await runtime.phase(label, async signal => {
      const catalog = await runtime.waitForProjects([runtime.project, localPath], signal);
      const project = catalog.find(entry => path.resolve(entry.rootPath) === runtime.project);
      const local = catalog.find(entry => path.resolve(entry.rootPath) === localPath);
      assert.ok(project && local, "The daemon must serve the isolated checkout and the plain folder");

      const endpoint = runtime.daemonEndpoint;
      assert.deepEqual(await readDaemonEndpoint(path.join(runtime.dataRootPath, "daemon", "runtime.json")), endpoint);
      const health = await fetch(`${endpoint.origin}/healthz`, { signal });
      assert.ok(health.ok);
      assert.deepEqual(WorkbenchDaemonEndpointSchema.parse(await health.json()), endpoint);
      const stateQuery = runtime.workspace.observe({ kind: "appState", browserStateId });
      const appState = (await runtime.workspace.waitFor(stateQuery)).data;
      stateQuery.release();
      assert.ok(appState?.daemonRegistrationId, "The app must register its daemon");
      assert.ok(appState.registrations?.some(item => item.daemonId === runtime.daemonId));
      const service = await readServiceEndpoint(path.join(runtime.dataRootPath, "service", "runtime.json"));
      assert.ok(service);
      const identity = await fetch(`${service.origin}/_workbench-service/identity`, { signal });
      assert.ok(identity.ok);
      const hostIdentity = WorkbenchDaemonIdentitySchema.parse(await identity.json());
      await runtime.until(() => runtime.presentation.snapshot().data?.locations.some(item =>
        item.target.daemonId === hostIdentity.daemonId && item.target.projectId === project.id) ?? false, signal);
      const presentationFile = new Database(presentationDatabase, { readonly: true });
      try {
        assert.equal(presentationFile.pragma("user_version", { simple: true }), presentationSchema.currentVersion);
      } finally { presentationFile.close(); }

      runtime.markPhase(`${label}: compiled app assets`);
      const html = await (await fetch(new URL("/", runtime.appOrigin), { signal })).text();
      const urls = [...html.matchAll(/(?:src|href)=["']([^"']+\.(?:js|css)(?:\?[^"']*)?)["']/gu)].map(match => match[1]);
      assert.ok(urls.some(url => url.includes(".js")), "The app must serve a compiled script");
      assert.ok(urls.some(url => url.includes(".css")), "The app must serve compiled styles");
      for (const url of urls) {
        const response = await fetch(new URL(url, runtime.appOrigin), { signal });
        assert.ok(response.ok, `App ${url}: ${response.status}`);
        assert.ok((await response.arrayBuffer()).byteLength > 0);
      }

      runtime.markPhase(`${label}: threads, folder tree and Git through the app`);
      const projectState = await runtime.projectThreads(project.id, signal);
      assert.ok(projectState.projects.some(item => item.location.projectId === project.id && item.phase === "current"));
      const localLocation = { daemonId: runtime.daemonId, projectId: local.id };
      const tree = runtime.workspace.observe({ kind: "projectTree", location: localLocation });
      try {
        const observed = await runtime.workspace.waitFor(tree);
        assert.equal(observed.data?.projectId, local.id);
        assert.equal(path.resolve(observed.data!.snapshot.rootPath), localPath);
        const git = await runtime.workspace.daemon({ kind: "folder", location: localLocation })
          .git.workingTree.read({ projectId: local.id, preferCached: false });
        assert.deepEqual(git.errors, []);
        assert.ok(git.repositories.some(item => path.resolve(item.cwd) === localPath));
      } finally { tree.release(); }

      const database = new Database(serverDatabase, { readonly: true });
      try {
        assert.equal(database.pragma("user_version", { simple: true }), workbenchDatabaseSchema.currentVersion);
        assert.equal(Number(database.prepare("SELECT count(*) FROM workbench_thread_states").pluck().get()), capturedCounts.states);
        assert.equal(Number(database.prepare("SELECT count(*) FROM workbench_subagent_relationships").pluck().get()), capturedCounts.relationships);
        assert.ok(Number(database.prepare("SELECT count(*) FROM workbench_threads").pluck().get()) >= capturedCounts.threads);
      } finally { database.close(); }
      return { registrationId: appState.daemonRegistrationId, hostId: hostIdentity.daemonId };
    });

    // Boot 1: the copy migrates, and the app and daemon work on it.
    await runtime.start([], "lifecycle", MIGRATING_BOOT_READINESS_MS);
    const initialCatalog = await runtime.request<WorkbenchProjectsPayload>("project/catalog/read");
    assert.ok(initialCatalog.data.some(entry => path.resolve(entry.rootPath) === runtime.project),
      "The migrated daemon must retain its pinned Workbench checkout");
    const discoveryRoots = [path.dirname(runtime.project), locations.directory];
    const savedRoots = ProjectDiscoverySettingsResultSchema.parse(
      await runtime.request("project/discovery-settings/update", { paths: discoveryRoots }));
    assert.deepEqual(savedRoots, { accepted: true, paths: discoveryRoots });
    const migratedIdentity = await verifyApp("boot 1 (migrating) app checks");
    await runtime.phase("boot 1 Git arc storage conversion", async signal => await convertThroughDaemon(runtime, rehearsal, signal),
      CONVERSION_PHASE_MS);
    // Startup reconciliation reads arcs outside the Git gate; it must convert first rather than fail closed.
    assert.doesNotMatch(runtime.output, /storage has not been converted/u, "No arc read may reach unconverted storage");
    runtime.markPhase("boot 1 shutdown");
    assert.deepEqual(await runtime.stop(), { app: 0, daemon: 0 });
    assert.equal(await readDaemonEndpoint(path.join(runtime.dataRootPath, "daemon", "runtime.json")), null);
    const migratedBackups = await readDatabaseBackups(serverDatabase);
    if (captured.version < workbenchDatabaseSchema.currentVersion) {
      assert.ok(migratedBackups.some(backup => backup.version === captured.version),
        "Migrating must leave a rollback checkpoint at the copied schema");
    }
    runtime.markPhase("checking every converted checkout lost nothing");
    const converted = await verifyConversion(rehearsal, serverDatabase, t.signal);

    // Boot 2: the migrated files open as they are; nothing migrates or converts, and the app still works.
    const boot2Output = runtime.output.length;
    await runtime.start();
    assert.deepEqual(await verifyApp("boot 2 (already migrated) app checks"), migratedIdentity,
      "Reopening must keep the app registration and host identity");
    await runtime.phase("boot 2 Git arc reads without a provider", async signal => {
      // Project MCP servers and packages name only the thread; one converted owner per checkout must still read its arc.
      const owners = [...new Map(converted.owners.map(owner => [normalizePathKey(path.resolve(owner.cwd)), owner])).values()];
      const failures = (await Promise.all(owners.map(async ({ cwd, threadId }) => {
        const response = await fetch(new URL("/daemon/git-arc", runtime.origin), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "arcHeld", cwd, threadId }), signal,
        });
        return response.ok ? [] : [`arcHeld for ${threadId} at ${cwd}: ${await response.text()}`];
      }))).flat();
      assert.deepEqual(failures, [], `${failures.length} of ${owners.length} checkouts could not read a converted owner's arc`);
    });
    assert.doesNotMatch(runtime.output.slice(boot2Output), /arc storage conversion/u, "A converted checkout must never convert again");
    runtime.markPhase("boot 2 shutdown");
    assert.deepEqual(await runtime.stop(), { app: 0, daemon: 0 });
    assert.equal(await readDaemonEndpoint(path.join(runtime.dataRootPath, "daemon", "runtime.json")), null);
    assert.deepEqual(await readDatabaseBackups(serverDatabase), migratedBackups,
      "An already-migrated database must reopen without another migration checkpoint");
    for (const repository of rehearsal) {
      assert.deepEqual(arcStorage(await readGitArcStorage(repository.copy, t.signal)), converted.storage.get(repository.copy),
        `${repository.source}: a converted checkout must reopen without converting again`);
    }
    assertNoDuplicateClaimOwners(serverDatabase);
    console.log(`database schema ${captured.version} -> ${workbenchDatabaseSchema.currentVersion}; both boots passed their app checks;`,
      `converted ${rehearsal.length} checkouts: ${JSON.stringify(converted.summary)}`);
  } catch (error) {
    failed = true;
    failure = error;
    runtime.markPhase("migration or app checks failed; preserving diagnostics");
    throw error;
  } finally {
    try { await runtime.close({ preserveDiagnostics: failed }); }
    catch (cleanupError) {
      if (failed) throw new AggregateError([failure, cleanupError], "Migration scenario and cleanup both failed");
      throw cleanupError;
    }
  }
});
