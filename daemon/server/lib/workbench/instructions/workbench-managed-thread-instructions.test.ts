/* Exports: none. Protect managed-thread skill manifests, activation-only bodies, tool-gated docs, setting selectors, and what self-prompted harnesses get. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

const originalWorkbenchLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
let managed: typeof import("./workbench-managed-thread-instructions");
let libraryRoot = "";
let projectRoot = "";
let temporary: WorkbenchTemporaryDirectory | null = null;

before(async () => {
  temporary = await WorkbenchTemporaryDirectory.create("workbench-managed-instructions-");
  libraryRoot = temporary.path;
  projectRoot = path.join(temporary.path, "project");
  await fs.mkdir(projectRoot, { recursive: true });
  process.env.WORKBENCH_LIBRARY_ROOT = libraryRoot;
  managed = await import("./workbench-managed-thread-instructions");
});

after(async () => {
  if (originalWorkbenchLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
  else process.env.WORKBENCH_LIBRARY_ROOT = originalWorkbenchLibraryRoot;
  await temporary?.dispose();
});

function createContext(activatedSkillPaths: readonly string[] = []) {
  return {
    activatedSkillPaths,
    cwd: projectRoot,
    harness: "opencode" as const,
    managedThread: true,
    model: "gpt-test",
    readInstructionTools: async () => [
      { id: "rg", codeModeEligible: true },
      { id: "git_arc_release", codeModeEligible: false },
    ],
    roots: [{ id: "project", isPrimary: true, name: "project", relativePath: "project", rootPath: projectRoot }],
    threadId: "managed-thread",
  };
}

const readNoLocalCapabilities = async () => ({ browseRawCommandsEnabled: false });

test("remote repository guidance follows one current audience tool catalogue", async () => {
  const input = '<docs tools="git_repo">read with <tool id="git_repo" /></docs>';
  for (const harness of ["codex", "opencode", "claude"] as const) {
    for (const subagentName of [null, "mira"]) {
      let available = false;
      let reads = 0;
      const context = {
        ...createContext(), harness, subagentName,
        readInstructionTools: async () => {
          reads++;
          return available ? [{ id: "git_repo", codeModeEligible: false }] : [];
        },
      };
      for (const enabled of [true, false, true]) {
        available = enabled;
        const before = reads;
        const filter = await managed.createManagedThreadFilter(context, readNoLocalCapabilities);
        const output = filter(input, "policy") ?? "";
        assert.equal(reads - before, 1);
        if (enabled) {
          const reference = harness === "codex" ? "tools.mcp__wbex__git_repo"
            : harness === "opencode" ? "wbex_git_repo" : "mcp__wb__git_repo";
          assert.equal(output, `read with \`${reference}\``);
        } else {
          assert.equal(output, "");
        }
      }
    }
  }
});

test("failed instruction tool catalogue reads propagate instead of guessing availability", async () => {
  const failure = new Error("catalogue unavailable");
  await assert.rejects(managed.createManagedThreadFilter({
    ...createContext(),
    readInstructionTools: async () => { throw failure; },
  }, readNoLocalCapabilities), error => error === failure);
});

test("proposal instructions resolve for parents but become handoff instructions for children", async () => {
  const base = createContext();
  const tools = async () => [{ id: "git_arc_propose", codeModeEligible: false }];
  const input = [
    "<>",
    "<docs tools=\"git_arc_propose\">propose with <tool id=\"git_arc_propose\" /></docs>",
    "<else>handoff</else>",
    "</>",
  ].join("\n");
  const parent = await managed.createManagedThreadFilter({ ...base, readInstructionTools: tools }, readNoLocalCapabilities);
  const child = await managed.createManagedThreadFilter({
    ...base, readInstructionTools: tools, subagentName: "mira",
  }, readNoLocalCapabilities);
  assert.match(parent(input, "policy") ?? "", /wbex_git_arc_propose/u);
  assert.doesNotMatch(parent(input, "policy") ?? "", /handoff/u);
  assert.equal(child(input, "policy"), "handoff");
});

test("managed prompts carry skill manifests while only activation carries bodies", async () => {
  const skillPath = path.join(projectRoot, ".agents", "skills", "iterate", "SKILL.md");
  const bodyMarker = "FRESH ITERATE SKILL BODY";
  const override = path.join(libraryRoot, "AGENTS.override.md");
  await fs.mkdir(path.dirname(skillPath), { recursive: true });
  await fs.mkdir(libraryRoot, { recursive: true });
  await fs.writeFile(skillPath, `---
name: iterate
description: Use when the user says /iterate.
---

${bodyMarker}
`, "utf8");
  await fs.writeFile(override, "{skills.catalog}\n", "utf8");
  const manifestEntry = '<skill name="iterate" trigger="Use when the user says /iterate." />';

  try {
    const instructions = await managed.buildWorkbenchManagedThreadInstructions(createContext(), readNoLocalCapabilities);
    const prompt = [instructions.baseInstructions ?? "", instructions.developerInstructions ?? ""].join("\n");
    assert.ok(prompt.includes(manifestEntry));
    assert.doesNotMatch(prompt, /<skill filename=/u);
    assert.doesNotMatch(prompt, new RegExp(bodyMarker, "u"));
    assert.doesNotMatch(prompt, /<\/skill>/u);

    const { catalog: activatedSkills } = await managed.buildWorkbenchManagedThreadActivatedSkills(
      createContext([skillPath]),
      readNoLocalCapabilities,
    );
    assert.match(activatedSkills ?? "", new RegExp(bodyMarker, "u"));
    assert.ok((activatedSkills ?? "").includes(manifestEntry.replace(" />", ">")));
    assert.doesNotMatch(activatedSkills ?? "", /<skill filename=/u);
  } finally {
    await Promise.all([override, skillPath].map(file => fs.rm(file, { force: true })));
  }
});

test("a prefix rebuilt from its stored input hashes the same until the instructions change", async () => {
  const override = path.join(libraryRoot, "AGENTS.override.md");
  await fs.mkdir(libraryRoot, { recursive: true });
  await fs.writeFile(override, "first policy\n", "utf8");
  try {
    const built = await managed.buildWorkbenchManagedThreadInstructions(createContext(), readNoLocalCapabilities);
    assert.ok(built.prefix);
    const rebuild = async () => (await managed.buildWorkbenchManagedThreadInstructions({
      ...built.prefix!.context, readInstructionTools: createContext().readInstructionTools,
    }, readNoLocalCapabilities)).prefix?.hash;
    assert.equal(await rebuild(), built.prefix.hash, "an unchanged prefix must never read as stale");
    await fs.writeFile(override, "second policy\n", "utf8");
    assert.notEqual(await rebuild(), built.prefix.hash);
  } finally {
    await fs.rm(override, { force: true });
  }
});

test("builds report the modes their own rendered text declares, base and each activated skill apart", async () => {
  const override = path.join(libraryRoot, "AGENTS.override.md");
  const skillPath = path.join(projectRoot, ".agents", "skills", "moded", "SKILL.md");
  await fs.mkdir(path.dirname(skillPath), { recursive: true });
  await fs.mkdir(libraryRoot, { recursive: true });
  await fs.writeFile(override, '<mode name="Base" deny="edit" />\n', "utf8");
  await fs.writeFile(skillPath, '---\nname: moded\ndescription: Use when asked for /moded.\n---\n\n<mode name="Skilled" />\n', "utf8");
  try {
    const instructions = await managed.buildWorkbenchManagedThreadInstructions(createContext(), readNoLocalCapabilities);
    assert.deepEqual(instructions.overlayLayers.flatMap(layer => layer.modes.map(mode => mode.name)), ["Base"]);
    assert.doesNotMatch(instructions.baseInstructions ?? "", /<mode /u, "agents read the declaration as a sentence");
    const { skillLayers } = await managed.buildWorkbenchManagedThreadActivatedSkills(createContext([skillPath]), readNoLocalCapabilities);
    assert.deepEqual(skillLayers.map(skill => [path.resolve(skill.path), skill.layer.modes.map(mode => mode.name)]), [[skillPath, ["Skilled"]]]);
  } finally {
    await Promise.all([override, skillPath].map(file => fs.rm(file, { force: true })));
  }
});

test("self-prompted harnesses get the workflow, packs and missing project pieces, never the base prompt or an agent", async () => {
  const files = {
    base: path.join(libraryRoot, "AGENTS.override.md"),
    agent: path.join(libraryRoot, "agents", "persona-test.md"),
    workflow: path.join(libraryRoot, "wb", "workflows", "SELFTEST.md"),
    pack: path.join(libraryRoot, "instructions", "pack-test.md"),
    project: path.join(projectRoot, "AGENTS.md"),
    linked: path.join(projectRoot, "linked-rule.md"),
  };
  await Promise.all(Object.values(files).map(file => fs.mkdir(path.dirname(file), { recursive: true })));
  await Promise.all([
    fs.writeFile(files.base, "BASE PROMPT MARKER\n{agent.prompt}\n", "utf8"),
    fs.writeFile(files.agent, "---\nname: persona-test\n---\n\nPERSONA MARKER\n", "utf8"),
    fs.writeFile(files.workflow, "WORKFLOW MARKER\n", "utf8"),
    fs.writeFile(files.pack, "PACK MARKER\n", "utf8"),
    fs.writeFile(files.project, 'PROJECT OWN TEXT\n<link href="./linked-rule.md" />\n', "utf8"),
    fs.writeFile(files.linked, "PROJECT LINKED MARKER\n", "utf8"),
  ]);
  const prompt = async (harness: "antigravity" | "claude") => {
    const built = await managed.buildWorkbenchManagedThreadInstructions({
      ...createContext(), harness, agentPath: "agents/persona-test.md", workflowIds: ["selftest"],
    }, readNoLocalCapabilities);
    return [built.baseInstructions ?? "", built.developerInstructions ?? ""].join("\n");
  };
  try {
    const antigravity = await prompt("antigravity");
    for (const present of [/WORKFLOW MARKER/u, /PACK MARKER/u, /PROJECT LINKED MARKER/u]) assert.match(antigravity, present);
    for (const absent of [/BASE PROMPT MARKER/u, /PERSONA MARKER/u, /PROJECT OWN TEXT/u]) assert.doesNotMatch(antigravity, absent);
    const claude = await prompt("claude");
    for (const present of [/BASE PROMPT MARKER/u, /PERSONA MARKER/u, /PROJECT OWN TEXT/u, /PROJECT LINKED MARKER/u]) assert.match(claude, present);
  } finally {
    await Promise.all(Object.values(files).map(file => fs.rm(file, { force: true })));
  }
});

test("docs gated on a capability-bound CLI tool follow injected local capabilities", async () => {
  const override = path.join(libraryRoot, "AGENTS.override.md");
  const rawMarker = "RAW BROWSE MECHANIC MARKER";
  await fs.mkdir(libraryRoot, { recursive: true });
  await fs.writeFile(override, [
    "base policy",
    "<docs tools=\"browse_raw\">",
    rawMarker,
    "</docs>",
  ].join("\n"), "utf8");
  const context = {
    ...createContext(),
    readInstructionTools: async () => [{
      id: "browse_raw", codeModeEligible: false, deferred: true, requiresCapability: "browseRawCommandsEnabled" as const,
    }],
  };

  try {
    const enabled = await managed.buildWorkbenchManagedThreadInstructions(
      context,
      async () => ({ browseRawCommandsEnabled: true }),
    );
    const disabled = await managed.buildWorkbenchManagedThreadInstructions(
      context,
      readNoLocalCapabilities,
    );
    assert.match(enabled.baseInstructions ?? "", new RegExp(rawMarker, "u"));
    assert.doesNotMatch(enabled.baseInstructions ?? "", /<docs/u);
    assert.doesNotMatch(disabled.baseInstructions ?? "", new RegExp(rawMarker, "u"));
  } finally {
    await fs.rm(override, { force: true });
  }
});

test("managed instructions and activated skills render provider tool references", async () => {
  const override = path.join(libraryRoot, "AGENTS.override.md");
  const skillPath = path.join(projectRoot, ".agents", "skills", "tools", "SKILL.md");
  await fs.mkdir(path.dirname(skillPath), { recursive: true });
  await fs.writeFile(override, 'use <tool id="rg" /> and <tool id="git_arc_release" />.\n', "utf8");
  await fs.writeFile(skillPath, "---\nname: tools\ndescription: Use when asked for /tools.\n---\n\ncall <tool id=\"git_arc_release\" />.\n", "utf8");
  try {
    const opencode = await managed.buildWorkbenchManagedThreadInstructions(createContext(), readNoLocalCapabilities);
    assert.match(opencode.baseInstructions ?? "", /`tools\.wb\.rg` and `wbex_git_arc_release`/u);
    assert.doesNotMatch(opencode.baseInstructions ?? "", /<tool id=/u);
    const codex = await managed.buildWorkbenchManagedThreadInstructions({
      ...createContext(), harness: "codex",
    }, readNoLocalCapabilities);
    assert.match(codex.baseInstructions ?? "", /`tools\.mcp__wb__rg` and `tools\.mcp__wbex__git_arc_release`/u);
    const { catalog: activated } = await managed.buildWorkbenchManagedThreadActivatedSkills(
      createContext([skillPath]), readNoLocalCapabilities,
    );
    assert.match(activated ?? "", /`wbex_git_arc_release`/u);
  } finally {
    await Promise.all([override, skillPath].map(file => fs.rm(file, { force: true })));
  }
});

test("slash-activated skills render source-relative imports and overrides before filtering", async () => {
  const projectSkillDirectory = path.join(projectRoot, ".agents", "skills", "expand");
  const librarySkillDirectory = path.join(libraryRoot, "skills", "library-expand");
  const projectSkillPath = path.join(projectSkillDirectory, "SKILL.md");
  const librarySkillPath = path.join(librarySkillDirectory, "SKILL.md");
  await Promise.all([
    fs.mkdir(projectSkillDirectory, { recursive: true }),
    fs.mkdir(librarySkillDirectory, { recursive: true }),
  ]);
  await Promise.all([
    fs.writeFile(projectSkillPath, "---\nname: expand\ndescription: Project expansion.\n---\nbase body\n"),
    fs.writeFile(path.join(projectSkillDirectory, "SKILL.override.md"), [
      "---", "name: expand", "description: Project expansion.", "---",
      "project <link href=\"./reference.md\" />",
      "<!-- private note -->",
      "<harness:opencode>call <tool id=\"rg\" /></harness:opencode>",
      "<model:gpt-other>wrong model</model:gpt-other>",
    ].join("\n")),
    fs.writeFile(path.join(projectSkillDirectory, "reference.md"), "project reference content\n"),
    fs.writeFile(librarySkillPath, "---\nname: library-expand\ndescription: Library expansion.\n---\nlibrary <link href=\"./reference.md\" />\n"),
    fs.writeFile(path.join(librarySkillDirectory, "reference.md"), "library reference content\n"),
  ]);

  try {
    const { catalog: output } = await managed.buildWorkbenchManagedThreadActivatedSkills(
      createContext([projectSkillPath, librarySkillPath]), readNoLocalCapabilities,
    );
    assert.match(output ?? "", /project project reference content/u);
    assert.match(output ?? "", /library library reference content/u);
    assert.match(output ?? "", /`tools\.wb\.rg`/u);
    assert.doesNotMatch(output ?? "", /base body|private note|wrong model|\{\.\/reference\.md\}|name: expand/u);
    assert.equal((output ?? "").split("<skill ").length - 1, 2);

    await fs.writeFile(path.join(projectSkillDirectory, "SKILL.override.md"), "---\nname: expand\n---\n<link href=\"./../../../../outside.md\" />\n");
    await assert.rejects(
      managed.buildWorkbenchManagedThreadActivatedSkills(
        createContext([projectSkillPath]), readNoLocalCapabilities,
      ),
      /escapes the selected skill source/u,
    );
  } finally {
    await Promise.all([
      fs.rm(projectSkillDirectory, { recursive: true, force: true }),
      fs.rm(librarySkillDirectory, { recursive: true, force: true }),
    ]);
  }
});
