/* No production exports. Git-backed wards for edit session previews, claim-gated apply, publish rollback, revert merges, ignored-only sessions and checkout imports. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { GitArcEditOperationSchema } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { runGitArcEditOperations } from "./git-arc-edit-operations.ts";
import GitArcEditPlanner from "./GitArcEditPlanner.ts";
import GitArcEditSessionController, { type GitArcEditArcPort } from "./GitArcEditSessionController.ts";
import GitArcRegistry from "./GitArcRegistry.ts";
import GitTestFixtureCache from "./GitTestFixtureCache.ts";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController.ts";
import WorkbenchGitRepository from "./WorkbenchGitRepository.ts";
import { EDIT_SESSION_ARC_READY_FIXTURE } from "./WorkbenchGitTestFixtures.ts";

const execFileAsync = promisify(execFile);
const fixtureCache = new GitTestFixtureCache();
const cases: Array<{ name: string; run: (context: TestContext) => Promise<void> }> = [];
const noPending = async () => [];
const TS_IMPORTS = {
  aliases: { "@/": "src" },
  extensions: [".tsx", ".ts"],
  globs: ["*.ts", "*.tsx"],
  pattern: String.raw`(?:from|import)\s*\(?\s*['"](?<path>[^'"]+)['"]`,
};

function editTest(name: string, run: (context: TestContext) => Promise<void>) {
  cases.push({ name, run });
}

function operations(values: object[]) {
  return values.map(value => GitArcEditOperationSchema.parse(value));
}

async function setup(context: TestContext, arcPort?: (port: GitArcEditArcPort) => GitArcEditArcPort) {
  const fixture = await fixtureCache.copy(EDIT_SESSION_ARC_READY_FIXTURE);
  context.after(fixture.dispose);
  const root = fixture.root;
  const checkpoints = new WorkbenchGitCheckpointController();
  const port = arcPort ? arcPort(checkpoints.editArcPort) : checkpoints.editArcPort;
  // Operations run in-process: the worker only moves them off the event loop.
  const sessions = new GitArcEditSessionController(port, new GitArcEditPlanner(async input => runGitArcEditOperations(input)));
  const owner = { cwd: root, threadId: "edit-thread" };
  const read = async (file: string) => await fs.readFile(path.join(root, file), "utf8");
  return { checkpoints, owner, read, registry: new GitArcRegistry(await WorkbenchGitRepository.open(root)), root, sessions };
}

editTest("previews write nothing, apply moves and rewrites references under claims, and end keeps the result", async (context) => {
  const { owner, read, registry, root, sessions } = await setup(context);
  const markdown = { globs: ["*.md"], pattern: String.raw`\]\((?<path>[^)]+)\)` };
  const preview = await sessions.start({
    checkPending: noPending, owner,
    operations: operations([{ from: "src/components/Widget.tsx", kind: "move", references: [TS_IMPORTS, markdown], to: "src/ui/Widget.tsx" }]),
  });
  assert.equal(preview.phase, "preview");
  assert.deepEqual(preview.files.map(({ lines, movedFrom, path: filePath }) => ({ lines, movedFrom, path: filePath })), [
    { lines: [1], movedFrom: undefined, path: "docs/notes.md" },
    { lines: [1], movedFrom: undefined, path: "src/app.tsx" },
    { lines: [], movedFrom: "src/components/Widget.tsx", path: "src/ui/Widget.tsx" },
  ]);
  assert.equal(await read("src/app.tsx"), "import Widget from \"./components/Widget\";\nimport { helper } from \"@/lib/helper\";\n\nexport default Widget;\n");
  await assert.rejects(fs.access(path.join(root, "src/ui/Widget.tsx")));

  const viewed = await sessions.view({ diffs: ["src/app.tsx:1", "src/components/Widget.tsx"], owner, page: 1 });
  assert.match(viewed.diffs[0]!.patch, /^\+import Widget from "\.\/ui\/Widget";$/mu);
  assert.match(viewed.diffs[1]!.patch, /No content changes; moved from src\/components\/Widget\.tsx/u);

  const applied = await sessions.tryApply({ checkPending: noPending, owner });
  assert.equal(applied.kind, "applied");
  if (applied.kind !== "applied") return;
  assert.equal(applied.result.matchedPreview, true);
  assert.equal(applied.result.files.length, 0, "a matched apply does not repeat the preview's rows");
  assert.equal(applied.result.fileCount, 3);
  assert.deepEqual(await sessions.tryApply({ checkPending: noPending, owner }), applied,
    "applying again, as after a timed-out wait, reports the applied session");
  assert.equal(await read("src/ui/Widget.tsx"), "export default function Widget() {\n  return null;\n}\n");
  await assert.rejects(fs.access(path.join(root, "src/components")), "emptied source folders are pruned");
  assert.match(await read("src/app.tsx"), /from "\.\/ui\/Widget"/u);
  assert.equal(await read("docs/notes.md"), "See [widget](../src/ui/Widget.tsx).\n");
  assert.deepEqual((await registry.find({ threadId: "edit-thread" }))?.claimedPaths,
    ["docs/notes.md", "src/app.tsx", "src/components/Widget.tsx", "src/ui/Widget.tsx"]);

  await assert.rejects(sessions.start({ checkPending: noPending, owner, operations: operations([{ kind: "replace", pattern: "a", replacement: "b" }]) }), /is applied/u);
  assert.equal((await sessions.end({ owner })).phase, "ended");
  await assert.rejects(sessions.view({ diffs: [], owner, page: 1 }), /no edit session/u);
  assert.match(await read("src/app.tsx"), /from "\.\/ui\/Widget"/u);
});

editTest("sibling claims block apply while unclaimed dirt and pending proposal paths reject it", async (context) => {
  const { owner, read, registry, root, sessions } = await setup(context);
  await registry.claim({
    checkpointCommit: await (await WorkbenchGitRepository.open(root)).currentHead(),
    claimedPaths: ["src/lib/helper.ts"], intentDescription: "", intentName: "helper work",
    proposalId: null, threadId: "sibling",
  });
  const replaceWidget = operations([{ kind: "replace", pattern: String.raw`\bWidget\b`, replacement: "Gadget", roots: ["src"] }]);
  const preview = await sessions.start({ checkPending: noPending, operations: replaceWidget, owner });
  assert.deepEqual(preview.collisions, [{ owner: "helper work", paths: ["src/lib/helper.ts"], threadId: "sibling" }]);
  assert.deepEqual(await sessions.tryApply({ checkPending: noPending, owner }), { kind: "blocked" });
  assert.match(await read("src/lib/helper.ts"), /"Widget"/u);

  await fs.writeFile(path.join(root, "src/app.tsx"), "import Widget from \"./components/Widget\";\n// local change\n");
  const appOnly = operations([{ globs: ["app.tsx"], kind: "replace", pattern: String.raw`\bWidget\b`, replacement: "Gadget", roots: ["src"] }]);
  assert.deepEqual((await sessions.start({ checkPending: noPending, operations: appOnly, owner })).blockedDirtyPaths, ["src/app.tsx"]);
  await assert.rejects(sessions.tryApply({ checkPending: noPending, owner }), /unclaimed dirty paths.*src\/app\.tsx/u);

  const widgetOnly = operations([{ globs: ["Widget.tsx"], kind: "replace", pattern: String.raw`\bWidget\b`, replacement: "Gadget", roots: ["src"] }]);
  const pending = async (absolutePaths: string[]) => absolutePaths;
  assert.deepEqual((await sessions.start({ checkPending: pending, operations: widgetOnly, owner })).blockedPendingPaths, ["src/components/Widget.tsx"]);
  await assert.rejects(sessions.tryApply({ checkPending: pending, owner }), /pending proposals/u);
  assert.match(await read("src/components/Widget.tsx"), /function Widget/u);
});

editTest("owned stacked paths are not unclaimed dirt, and editing them beyond the tip reactivates them", async (context) => {
  const { checkpoints, owner, read, root, sessions } = await setup(context);
  await checkpoints.editArcClaims({ ...owner, inherit: true, addPaths: ["src/app.tsx"] });
  await fs.writeFile(path.join(root, "src/app.tsx"), `${await read("src/app.tsx")}// sealed\n`);
  await checkpoints.createProposal({ ...owner, title: "seal app", description: "" });
  await checkpoints.stackArc({ ...owner, title: "app layer" });
  assert.ok(!(await checkpoints.readScope(owner))?.claimedPaths.includes("src/app.tsx"), "stacking leaves only a baseline guard");

  const appOnly = operations([{ globs: ["app.tsx"], kind: "replace", pattern: String.raw`\bWidget\b`, replacement: "Gadget", roots: ["src"] }]);
  assert.deepEqual((await sessions.start({ checkPending: noPending, operations: appOnly, owner })).blockedDirtyPaths, []);
  assert.equal((await sessions.tryApply({ checkPending: noPending, owner })).kind, "applied");
  assert.match(await read("src/app.tsx"), /Gadget[\s\S]*\/\/ sealed/u);
  assert.ok((await checkpoints.readScope(owner))?.claimedPaths.includes("src/app.tsx"));
});

editTest("a failed publication restores every written file and keeps the session in preview", async (context) => {
  const { owner, read, root, sessions } = await setup(context, port => ({
    ...port,
    claimAndWrite: async ({ write }) => await write(async () => { throw new Error("publish failed"); }, []),
  }));
  await sessions.start({
    checkPending: noPending, owner,
    operations: operations([
      { from: "src/components", kind: "move", references: [TS_IMPORTS], to: "src/ui" },
      { kind: "replace", pattern: "helper", replacement: "assist", roots: ["src/lib"] },
    ]),
  });
  await assert.rejects(sessions.tryApply({ checkPending: noPending, owner }), /publish failed/u);
  assert.match(await read("src/components/Widget.tsx"), /function Widget/u);
  assert.match(await read("src/lib/helper.ts"), /helper/u);
  assert.match(await read("src/app.tsx"), /"\.\/components\/Widget"/u);
  await assert.rejects(fs.access(path.join(root, "src/ui")));
  assert.equal((await sessions.view({ diffs: [], owner, page: 1 })).phase, "preview");
});

editTest("revert reverse-applies onto current files, keeping later edits and marking conflicts", async (context) => {
  const { owner, read, registry, root, sessions } = await setup(context);
  await sessions.start({
    checkPending: noPending, owner,
    operations: operations([{ kind: "replace", pattern: String.raw`\bWidget\b`, replacement: "Gadget", roots: ["src"] }]),
  });
  assert.equal((await sessions.tryApply({ checkPending: noPending, owner })).kind, "applied");
  await fs.writeFile(path.join(root, "src/app.tsx"), (await read("src/app.tsx")).replace("\n\n", "\n// later edit\n\n"));
  await fs.writeFile(path.join(root, "src/lib/helper.ts"), "export const helper = \"Contraption\";\n");

  const reverted = await sessions.revert({ checkPending: noPending, owner });
  assert.equal(reverted.phase, "reverted");
  assert.deepEqual(reverted.conflictedPaths, ["src/lib/helper.ts"]);
  assert.equal(await read("src/app.tsx"), "import Widget from \"./components/Widget\";\nimport { helper } from \"@/lib/helper\";\n// later edit\n\nexport default Widget;\n");
  assert.match(await read("src/lib/helper.ts"), /^<<<<<<< /mu);
  assert.equal(await read("src/components/Widget.tsx"), "export default function Widget() {\n  return null;\n}\n");
  assert.equal(reverted.releasedCount, 1, "only session claims that ended clean are released");
  assert.deepEqual((await registry.find({ threadId: "edit-thread" }))?.claimedPaths,
    ["docs/notes.md", "src/app.tsx", "src/lib/helper.ts"]);
});

editTest("ignored-only sessions apply and revert without an arc or claims", async (context) => {
  const { owner: arcOwner, read, registry, root, sessions } = await setup(context);
  const owner = { ...arcOwner, threadId: "loose-thread" };
  await fs.mkdir(path.join(root, ".local"), { recursive: true });
  await fs.writeFile(path.join(root, ".local/config.json"), "{\"host\":\"old\"}\n");
  const replaceHost = operations([{ kind: "replace", pattern: "old", replacement: "new", roots: [".local"] }]);
  await assert.rejects(sessions.start({ checkPending: noPending, operations: replaceHost, owner }), /change no files/u);

  const preview = await sessions.start({
    checkPending: noPending, owner,
    operations: operations([{ includeIgnored: true, kind: "replace", pattern: "old", replacement: "new", roots: [".local"] }]),
  });
  assert.deepEqual(preview.files.map(({ ignored, path: filePath }) => ({ ignored, path: filePath })), [{ ignored: true, path: ".local/config.json" }]);
  assert.equal((await sessions.tryApply({ checkPending: noPending, owner })).kind, "applied");
  assert.equal(await read(".local/config.json"), "{\"host\":\"new\"}\n");
  assert.equal(await registry.find({ threadId: "loose-thread" }), null);
  await sessions.revert({ checkPending: noPending, owner });
  assert.equal(await read(".local/config.json"), "{\"host\":\"old\"}\n");
});

async function cloneInto(root: string, relative: string) {
  const clone = path.join(root, relative);
  // The fixture checks out LF; a CRLF clone proves imports merge across line-ending conversions.
  await execFileAsync("git", ["clone", "--quiet", "--config", "core.autocrlf=true", root, clone]);
  return clone;
}

editTest("imports merge another checkout's changes onto local edits, mark overlaps, compose with replacements and revert", async (context) => {
  const { checkpoints, owner, read, registry, root, sessions } = await setup(context);
  const clone = await cloneInto(root, ".local/clone");
  await fs.appendFile(path.join(clone, "src/app.tsx"), "// from clone\r\n");
  await fs.writeFile(path.join(clone, "src/lib/helper.ts"), "export const helper = \"Clone\";\r\n");
  await fs.rm(path.join(clone, "src/components/Widget.tsx"));
  await fs.writeFile(path.join(clone, "src/new.ts"), "export const origin = \"clone\";\n");
  await checkpoints.editArcClaims({ ...owner, inherit: true, addPaths: ["src/app.tsx", "src/lib/helper.ts"] });
  const localApp = (await read("src/app.tsx")).replace("import Widget", "import LocalWidget");
  await fs.writeFile(path.join(root, "src/app.tsx"), localApp);
  await fs.writeFile(path.join(root, "src/lib/helper.ts"), "export const helper = \"Local\";\n");

  const preview = await sessions.start({
    checkPending: noPending, owner,
    operations: operations([
      { from: ".local/clone", kind: "import" },
      { globs: ["new.ts"], kind: "replace", pattern: "\"clone\"", replacement: "\"landed\"", roots: ["src"] },
    ]),
  });
  assert.deepEqual(preview.files.map(file => file.path), ["src/app.tsx", "src/components/Widget.tsx", "src/lib/helper.ts", "src/new.ts"]);
  assert.deepEqual(preview.conflictedPaths, ["src/lib/helper.ts"]);
  assert.equal(await read("src/app.tsx"), localApp, "previews write nothing");

  const applied = await sessions.tryApply({ checkPending: noPending, owner });
  assert.equal(applied.kind, "applied");
  if (applied.kind !== "applied") return;
  assert.deepEqual(applied.result.conflictedPaths, ["src/lib/helper.ts"]);
  assert.equal(await read("src/app.tsx"), `${localApp}// from clone\n`, "local and imported hunks both land");
  assert.match(await read("src/lib/helper.ts"), /^<<<<<<< [\s\S]*"Local"[\s\S]*"Clone"[\s\S]*>>>>>>> /mu);
  await assert.rejects(fs.access(path.join(root, "src/components/Widget.tsx")));
  assert.match(await read("src/new.ts"), /^export const origin = "landed";\r?\n$/u, "replacements run over imported text");
  const claimed = (await registry.find({ threadId: "edit-thread" }))?.claimedPaths ?? [];
  assert.ok(claimed.includes("src/new.ts") && claimed.includes("src/components/Widget.tsx"));

  await sessions.revert({ checkPending: noPending, owner });
  assert.equal(await read("src/app.tsx"), localApp);
  assert.equal(await read("src/lib/helper.ts"), "export const helper = \"Local\";\n", "conflict markers revert to the local side");
  assert.match(await read("src/components/Widget.tsx"), /function Widget/u);
  await assert.rejects(fs.access(path.join(root, "src/new.ts")));
});

editTest("imports reject this repository and its folders, and an unchanged checkout changes nothing", async (context) => {
  const { owner, root, sessions } = await setup(context);
  await fs.mkdir(path.join(root, ".local/plain"), { recursive: true });
  for (const from of [".", ".local/plain"]) {
    await assert.rejects(sessions.start({ checkPending: noPending, operations: operations([{ from, kind: "import" }]), owner }), /inside this repository/u);
  }
  await cloneInto(root, ".local/clone");
  await assert.rejects(sessions.start({ checkPending: noPending, operations: operations([{ from: ".local/clone", kind: "import" }]), owner }), /change no files/u);
});

test("Git arc edit sessions", { concurrency: 5 }, async (context) => {
  await Promise.all(cases.map(async ({ name, run }) => await context.test(name, { concurrency: true }, run)));
});
