/*
 * No production exports. Tests protect that a build pins exactly the prefix its stored input rebuilds, that unidentified builds
 * pin nothing, that a thread's skill list stays as its prefix froze it until compaction asks for a refreeze, and that activated skill
 * bodies are filtered fresh from disk and pinned.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadInstructionOverlayStore from "../database/thread-state/WorkbenchThreadInstructionOverlayStore";
import type { WorkbenchInstructionPin } from "./WorkbenchThreadInstructionPins";

const originalLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
let library: WorkbenchTemporaryDirectory | null = null;
let Builder: typeof import("./WorkbenchThreadInstructionBuilder.js").default;
let Pins: typeof import("./WorkbenchThreadInstructionPins.js").default;
let readTools: () => Promise<readonly import("../lib/workbench/instructions/instruction-tool-reference.js").WorkbenchInstructionTool[]>;

before(async () => {
  library = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-library-");
  process.env.WORKBENCH_LIBRARY_ROOT = library.path;
  // The prompt library reads its root at import.
  Builder = (await import("./WorkbenchThreadInstructionBuilder.js")).default;
  Pins = (await import("./WorkbenchThreadInstructionPins.js")).default;
  const { listWorkbenchInstructionTools } = await import("../lib/workbench/instructions/instruction-tool-reference.js");
  const { listWorkbenchAgentCommands } = await import("../lib/workbench/commands/workbench-agent-command-registry.js");
  readTools = async () => listWorkbenchInstructionTools(listWorkbenchAgentCommands());
});

after(async () => {
  if (originalLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
  else process.env.WORKBENCH_LIBRARY_ROOT = originalLibraryRoot;
  await library?.dispose();
});

/** A builder over the real pins and store, for one thread row named "thread". */
function builder(context: TestContext, root: string) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
  database.prepare(`INSERT INTO workbench_threads
    (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('thread', ?, ?, 'thread', 1, 1, 1, 1)`).run(testProjectIds.project, root);
  context.after(() => database.close());
  const store = new WorkbenchThreadInstructionOverlayStore(database);
  const storedPins = new Pins({
    execute: async command => store.execute(command),
    readToolFingerprint: async () => "tools",
    rebuildPrefixHash: async prefix => await owner.prefixHash(prefix),
  });
  const pins: Array<{ threadId: string; pin: WorkbenchInstructionPin }> = [];
  const roots: string[] = [];
  const owner = new Builder({
    readThreadRequest: async threadId => ({ harness: "codex", model: null, threadId, projectId: "project", cwd: root }),
    readRoots: async projectId => {
      roots.push(projectId);
      return {
        roots: [{ id: "project", isPrimary: true, name: "project", relativePath: ".", rootPath: root }],
        nestedRoots: [{ id: "blitz", rootPath: `${root}/vendor/blitz`, patch: "vendor/patches/blitz.patch" }],
      };
    },
    readWorkflowIds: async () => ["daemon"],
    readInstructionTools: () => readTools(),
    readLocalCapabilities: async () => ({ browseRawCommandsEnabled: false }),
    workbenchOrigin: "http://127.0.0.1:4500",
    pins: {
      pin: async (threadId, pin) => { pins.push({ threadId, pin }); await storedPins.pin(threadId, pin); },
      read: threadId => storedPins.read(threadId),
      readSkills: threadId => storedPins.readSkills(threadId),
      readPrefix: threadId => storedPins.readPrefix(threadId),
    },
  });
  return { owner, pins, roots, storedPins };
}

const skill = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

async function writeSkill(root: string, name: string, description: string, body: string) {
  const file = path.join(root, ".agents", "skills", name, "SKILL.md");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, skill(name, description, body), "utf8");
  return file;
}

test("a build pins the prefix its stored input rebuilds, and a build without a thread pins nothing", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-");
  context.after(() => temporary.dispose());
  await fs.writeFile(path.join(temporary.path, "AGENTS.md"), "project rule\n", "utf8");
  const { owner, pins, roots } = builder(context, temporary.path);
  const request = { harness: "claude" as const, model: "model", projectId: "project", cwd: temporary.path, workflowIds: ["default"] };
  const built = await owner.build({ ...request, threadId: "thread" });
  assert.match(built.developerInstructions ?? "", /project rule/u);
  assert.deepEqual(roots, ["project"], "roots come from the project when the caller has none");
  assert.ok(built.baseInstructions?.includes(`${temporary.path}/vendor/blitz`), "nested roots are listed beside the project's");
  const [pinned] = pins;
  assert.equal(pinned?.threadId, "thread");
  const prefix = pinned && "base" in pinned.pin ? pinned.pin.prefix : null;
  assert.ok(prefix);
  assert.equal(prefix.context.workbenchOrigin, "http://127.0.0.1:4500");
  assert.equal(prefix.context.nestedRoots?.[0]?.id, "blitz", "the stored input keeps nested roots, so rebuilds list them too");
  assert.equal(await owner.prefixHash(prefix.context), prefix.hash);

  assert.equal(built.unpinned, null, "a pinned build leaves nothing to pin later");
  const unidentified = await owner.build({ ...request, threadId: null });
  assert.equal(pins.length, 1);
  assert.ok(unidentified.unpinned, "a build before its thread has an id hands back what it delivered");
});

test("a build made before its thread had an id is delivered once pinned under the id the provider later assigned", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-late-pin-");
  context.after(() => temporary.dispose());
  await fs.writeFile(path.join(temporary.path, "AGENTS.md"), "project rule\n", "utf8");
  const { owner } = builder(context, temporary.path);
  const built = await owner.build({ harness: "codex", model: "model", projectId: "project", cwd: temporary.path, threadId: null });
  assert.ok(built.unpinned);
  await owner.pin("thread", built.unpinned);
  const delivered = await owner.delivered("thread");
  assert.equal(delivered?.matches, true);
  assert.equal(delivered?.rebuilt.developerInstructions, built.developerInstructions);
});

test("delivered instructions rebuild the thread's pinned input and tell whether current files still match it", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-delivered-");
  context.after(() => temporary.dispose());
  const agents = path.join(temporary.path, "AGENTS.md");
  await fs.writeFile(agents, "project rule\n", "utf8");
  const { owner } = builder(context, temporary.path);
  assert.equal(await owner.delivered("thread"), null, "a thread never pinned has nothing delivered");

  const request = { harness: "claude" as const, model: "model", projectId: "project", cwd: temporary.path, threadId: "thread", workflowIds: ["default"] };
  const built = await owner.build(request);
  const delivered = await owner.delivered("thread");
  assert.equal(delivered?.matches, true);
  assert.equal(delivered?.context.workflowIds?.[0], "default");
  assert.equal(delivered?.rebuilt.developerInstructions, built.developerInstructions);

  await fs.writeFile(agents, "edited rule\n", "utf8");
  const edited = await owner.delivered("thread");
  assert.equal(edited?.matches, false);
  assert.match(edited?.rebuilt.developerInstructions ?? "", /edited rule/u);
});

test("a thread's build without workflows runs the thread's own, never a provider-guessed default", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-workflows-");
  context.after(() => temporary.dispose());
  const { owner } = builder(context, temporary.path);
  const request = { harness: "codex" as const, model: "model", projectId: "project", cwd: temporary.path, threadId: "thread" };
  await owner.build(request);
  assert.deepEqual((await owner.delivered("thread"))?.context.workflowIds, ["daemon"]);
  await owner.build({ ...request, workflowIds: ["default"] });
  assert.deepEqual((await owner.delivered("thread"))?.context.workflowIds, ["default"], "a sent selection wins");
});

test("a thread's skill list stays as its prefix froze it, keeps what the agent was told, and refreezes after compaction", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-frozen-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  await writeSkill(root, "alpha", "Use for alpha.", "ALPHA");
  const { owner, pins, storedPins } = builder(context, root);
  const request = { harness: "claude" as const, model: "model", threadId: "thread", projectId: "project", cwd: root };
  const hashOf = (index: number) => {
    const pin = pins[index]?.pin;
    return pin && "base" in pin ? pin.prefix?.hash : undefined;
  };

  assert.match((await owner.build(request)).baseInstructions ?? "", /<skill name="alpha"/u);
  await writeSkill(root, "beta", "Use for beta.", "BETA");
  assert.doesNotMatch((await owner.build(request)).baseInstructions ?? "", /name="beta"/u, "a new skill never rewrites the prefix");
  assert.equal(hashOf(1), hashOf(0));
  assert.equal(await storedPins.prefixStale("thread"), false, "skill edits never make the prefix stale");

  const told = (await storedPins.readSkills("thread"))!;
  const names = (entries: readonly { name: string }[]) => entries.map(entry => entry.name).filter(name => /^(alpha|beta)$/u.test(name));
  assert.deepEqual(names(told.frozen), ["alpha"]);
  const live = [...told.frozen, { name: "beta", trigger: "Use for beta.", digest: "beta" }];
  await storedPins.noteSkills("thread", live);
  await owner.build(request);
  assert.deepEqual((await storedPins.readSkills("thread"))?.known, live, "what the agent was told outlives a re-pin");

  await storedPins.startFreshContext("thread");
  assert.deepEqual(await storedPins.readSkills("thread"), { frozen: told.frozen, known: told.frozen, refreeze: true });
  assert.match((await owner.build(request)).baseInstructions ?? "", /name="beta"/u);
  const refrozen = (await storedPins.readSkills("thread"))!;
  assert.deepEqual(names(refrozen.frozen), ["alpha", "beta"]);
  assert.equal(refrozen.refreeze, false);
  assert.deepEqual(refrozen.known, refrozen.frozen);
});

test("a thread's Library instruction checks its slots, then fills them, so filled values never act as selectors", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-slots-");
  context.after(() => temporary.dispose());
  const file = path.join(library!.path, "wb", "builder-slots-test.md");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "<><if check=\"sender.type === 'user'\">user {sender.id}</if><else>other {sender.id}</else></>\n", "utf8");
  context.after(() => fs.rm(file, { force: true }));
  const { owner } = builder(context, temporary.path);
  const markup = "<if check=\"x\">y</if>";
  assert.equal(await owner.threadInstruction("thread", "wb/builder-slots-test.md", { "sender.type": "user", "sender.id": markup }), `user ${markup}`);
  assert.equal(await owner.threadInstruction("thread", "wb/builder-slots-test.md", { "sender.type": "agent", "sender.id": "a" }), "other a");
  assert.equal(await owner.threadInstruction("thread", "wb/builder-slots-test.md"), "other {sender.id}", "without slots they stay for the caller");
});

test("activated skill bodies are filtered fresh from disk and pinned as the thread's skill layers", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-builder-skills-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  const iterate = await writeSkill(root, "iterate", "Use when the user says /iterate & the project allows it.", "FRESH ITERATE BODY");
  await writeSkill(root, "brainstorm", "Use when the user says /brainstorm.", "INACTIVE BRAINSTORM BODY");
  const { owner, pins } = builder(context, root);
  const request = { harness: "codex" as const, model: null, threadId: "thread", projectId: "project", cwd: root };

  const catalog = await owner.skills(request, [iterate, iterate]) ?? "";
  assert.match(catalog, /FRESH ITERATE BODY/u);
  assert.doesNotMatch(catalog, /INACTIVE BRAINSTORM BODY|\nname: iterate\n|<skill filename=/u);
  assert.ok(catalog.includes('<skill name="iterate" trigger="Use when the user says /iterate &amp; the project allows it.">'));
  assert.equal(pins.length, 1);
  assert.ok("skills" in pins[0].pin && pins[0].pin.skills.length === 1);

  await fs.writeFile(iterate, skill("iterate", "Use when the user says /iterate.", "REVISED ITERATE BODY"), "utf8");
  const revised = await owner.skills(request, [iterate]) ?? "";
  assert.match(revised, /REVISED ITERATE BODY/u);
  assert.doesNotMatch(revised, /FRESH ITERATE BODY/u);
  assert.equal(await owner.skills(request, [path.join(root, "arbitrary.md")]), null);
});
