/* Exports: none. Tests protect Codex instructions, filtering, compact skill listing, caller config, and MCP capability stamping. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { after, before, test } from "node:test";

import type { JsonRpcRequest } from "../../bridge-types";
import { readCreationInstructionPin } from "./codex-instruction-pin";

const originalWorkbenchLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
let testWorkbenchLibraryRoot = "";
let testWorkbenchLibraryTemporary: WorkbenchTemporaryDirectory | null = null;
let codexAdapter: (typeof import("./codex-instruction-test-adapter.js"))["createTestCodexInstructionAdapter"];

before(async () => {
  testWorkbenchLibraryTemporary = await WorkbenchTemporaryDirectory.create("workbench-codex-instruction-library-");
  testWorkbenchLibraryRoot = testWorkbenchLibraryTemporary.path;
  process.env.WORKBENCH_LIBRARY_ROOT = testWorkbenchLibraryRoot;
  codexAdapter = (await import("./codex-instruction-test-adapter.js")).createTestCodexInstructionAdapter;
});

after(async () => {
  if (originalWorkbenchLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
  else process.env.WORKBENCH_LIBRARY_ROOT = originalWorkbenchLibraryRoot;
  await testWorkbenchLibraryTemporary?.dispose();
});

function readPromptInstructions(request: JsonRpcRequest) {
  const params = request.params as {
    baseInstructions?: string | null;
    developerInstructions?: string | null;
  };
  return {
    baseInstructions: params.baseInstructions ?? null,
    developerInstructions: params.developerInstructions ?? null,
  };
}


test("voice assembly omits the selected agent while preserving role-targeted packs", async () => {
  const { buildWorkbenchPromptInstructions, filterWorkbenchInstructionContent } = await import("../../lib/workbench/instructions/workbench-prompt-assembly");
  const { default: buildWorkbenchOwnedPromptFields } = await import("./codex-owned-prompt");
  await buildWorkbenchPromptInstructions();
  const override = path.join(testWorkbenchLibraryRoot, "AGENTS.override.md");
  const agent = path.join(testWorkbenchLibraryRoot, "agents", "voice-fixture.md");
  const pack = path.join(testWorkbenchLibraryRoot, "instructions", "voice-fixture.md");
  await fs.writeFile(override, [
    "<role:agent>\nordinary-only-policy\n</role:agent>",
    "{agent.prompt}",
    "<role:voice-to-text>\n{voice.instruction-packs}\n</role:voice-to-text>",
    "{workflow.content}",
  ].join("\n"));
  await fs.writeFile(agent, "selected-agent-fixture");
  await fs.writeFile(pack, "<role:agent>\nordinary-pack-fixture\n</role:agent>\n<role:voice-to-text>\nvoice-pack-fixture\n</role:voice-to-text>");
  try {
    const prompt = await buildWorkbenchPromptInstructions({
      role: "voice-to-text", harness: "codex", agentPath: "library:agents/voice-fixture.md",
      workflowIds: ["default"],
    });
    const resolved = filterWorkbenchInstructionContent(prompt.baseInstructions, {
      role: "voice-to-text", harness: "codex", model: "model", shell: "pwsh", facts: { workspace: new Set() },
      field: "voice fixture", onWarning: warning => { throw new Error(warning.message); },
    });
    assert.doesNotMatch(resolved ?? "", /selected-agent-fixture/);
    assert.match(resolved ?? "", /voice-pack-fixture/);
    assert.doesNotMatch(resolved ?? "", /ordinary-(?:only-policy|pack-fixture)/);
    assert.equal(prompt.developerInstructions, null);
    const fields = buildWorkbenchOwnedPromptFields(resolved, "");
    assert.equal(fields.baseInstructions, resolved);
    assert.equal(fields.developerInstructions, "");
    assert.equal(fields.config.project_doc_max_bytes, 0);
    assert.equal(fields.config.developer_instructions, "");
    assert.equal(fields.config.instructions, "");
  } finally {
    await Promise.all([override, agent, pack].map(file => fs.rm(file)));
  }
});

test("configured creation, resume and fork retain tool docs and workspace mechanics in the final packet", async () => {
  const adapter = codexAdapter("ws://127.0.0.1:4500", process.cwd());
  await adapter.augment({ method: "thread/start", params: {}, workbenchPromptContext: {} }, "thread/start");
  const override = path.join(testWorkbenchLibraryRoot, "AGENTS.override.md");
  const selectors = {
    "thread-state": ["<docs tools=\"thread_state\">", "</docs>"],
    "subagent-only": ["<docs tools=\"subagent_create\">", "</docs>"],
    "thread-git": ["<workspace:project>", "</workspace:project>"],
    "thread-recall": ["<docs tools=\"thread_recall\">", "</docs>"],
    "thread-refresh": ["<docs tools=\"thread_refresh\">", "</docs>"],
    "long-waits": ["<docs tools=\"message_wait\">", "</docs>"],
  } as const;
  const mechanics = Object.keys(selectors) as Array<keyof typeof selectors>;
  await fs.writeFile(override, [
    ...mechanics.map(mechanic => `${selectors[mechanic][0]}\nfixture ${mechanic}\n${selectors[mechanic][1]}`),
    "<model:model>\nfixture matching model\n</model:model>",
    "<model:other>\nfixture other model\n</model:other>",
    "use <tool id=\"rg\" /> and <tool id=\"git_arc_release\" />.",
  ].join("\n"));
  try {
    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      for (const subagentName of [null, "Akari"]) {
        const configured = adapter.withThreadConfiguration({ method, params: {} }, {
          cwd: process.cwd(), projectId: "project", roots: [], subagentName, maxContextWindowTokens: null,
          threadId: method === "thread/start" ? null : "thread",
          settings: { harness: "codex", model: "model", agentPath: null, reasoningEffort: null, serviceTier: null },
        });
        const augmented = await adapter.augment(configured, method);
        assert.equal(readCreationInstructionPin(augmented) !== null, method === "thread/start", `${method} carries a pin only before Codex assigns an id`);
        const packet = readPromptInstructions(augmented).baseInstructions ?? "";
        assert.match(packet, /`tools\.mcp__wb__rg` and `tools\.mcp__wbex__git_arc_release`/u);
        assert.doesNotMatch(packet, /<tool id=/u);
        for (const mechanic of mechanics) {
          assert.equal(packet.includes(`fixture ${mechanic}`), mechanic !== "subagent-only" || subagentName === null, `${method} ${subagentName} ${mechanic}`);
        }
        assert.match(packet, /fixture matching model/u);
        assert.doesNotMatch(packet, /fixture other model/u);
      }
    }
  } finally {
    await fs.rm(override);
  }
});

test("Codex runs at the model's maximum window whatever is selected, and admission config never leaks into turns", () => {
  const adapter = codexAdapter("ws://127.0.0.1:1", process.cwd());
  const configuration = {
    cwd: process.cwd(), projectId: "project", roots: [], subagentName: null, threadId: "thread", maxContextWindowTokens: 1_000_000,
    settings: { agentPath: null, harness: "codex" as const, model: "model", reasoningEffort: null, serviceTier: null, contextWindowTokens: 600_000 },
  };
  for (const method of ["thread/start", "thread/resume"]) {
    const configured = adapter.withThreadConfiguration({ method, params: { config: { unrelated: true } } }, configuration);
    const config = (configured.params as { config: Record<string, number | boolean> }).config;
    assert.equal(config.model_context_window, 1_000_000, "the selection only moves Workbench's own compaction");
    assert.equal(config.unrelated, true);
  }
  const unknown = adapter.withThreadConfiguration({ method: "thread/start", params: {} }, { ...configuration, maxContextWindowTokens: null });
  assert.equal("model_context_window" in (unknown.params as { config: object }).config, false, "an unknown maximum keeps Codex's own window");
  const turn = adapter.withThreadConfiguration({ method: "turn/start", params: { input: [] } }, configuration);
  assert.equal("config" in (turn.params as object), false);
});

test("daemon thread configuration replaces stale caller settings while preserving message intent", () => {
  const adapter = codexAdapter("ws://127.0.0.1:1", process.cwd());
  const input = [{ type: "text", text: "answer", text_elements: [] }];
  const result = adapter.withThreadConfiguration({
    method: "turn/start",
    params: { input, model: "stale", serviceTier: "fast", effort: "high", collaborationMode: { mode: "plan", settings: { model: "stale", reasoning_effort: "high" } } },
    workbenchPromptContext: { agentPath: "wrong.md", cwd: "wrong", projectId: "wrong", activatedSkillPaths: ["skill.md"], workflowIds: ["custom"] },
  }, {
    cwd: process.cwd(), projectId: "owned", roots: [], threadId: "thread", subagentName: null, maxContextWindowTokens: null,
    settings: { agentPath: null, harness: "codex", model: "owned-model", reasoningEffort: null, serviceTier: null },
  });
  const params = result.params as Record<string, unknown>;
  assert.equal(params.model, "owned-model");
  assert.equal(params.serviceTier, null);
  assert.equal(params.effort, null);
  assert.deepEqual(params.input, input);
  assert.deepEqual(params.collaborationMode, { mode: "plan", settings: { model: "owned-model", reasoning_effort: null } });
  const context = result.workbenchPromptContext as Record<string, unknown>;
  assert.equal(context.agentPath, null);
  assert.equal(context.cwd, process.cwd());
  assert.equal(context.projectId, "owned");
  assert.deepEqual(context.activatedSkillPaths, ["skill.md"]);
  assert.deepEqual(context.workflowIds, ["custom"]);
});

test("start, resume, and fork rebuild one filtered project prefix and disable native project docs", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-codex-project-instructions-");
  const root = temporary.path;
  const adapter = codexAdapter("ws://0.0.0.0:4500", root);
  const clientScopes = new Set<string>();
  const prompts: ReturnType<typeof readPromptInstructions>[] = [];
  const roots = [{ id: "project", isPrimary: true, name: "project", relativePath: "project", rootPath: root }];

  try {
    await fs.writeFile(
      path.join(root, "AGENTS.md"),
      "project root\n<!-- source-only note -->\n<link href=\"./project-rule\" />\n",
      "utf8",
    );
    await fs.writeFile(path.join(root, "project-rule.md"), "project rule revision one\n", "utf8");

    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      const result = await adapter.augment({
        method,
        params: {
          config: {
            bypass_hook_trust: false,
            existing_setting: "preserved",
            mcp_servers: { docs: { url: "https://example.com/mcp" } },
            project_doc_max_bytes: 65_536,
          },
          threadId: "thread",
        },
        workbenchPromptContext: {
          cwd: root,
          instructionScope: "threadUtilities",
          roots,
          threadId: "thread",
        },
      }, method);
      prompts.push(readPromptInstructions(result));
      const config = (result.params as { config: Record<string, unknown> }).config;
      assert.equal(config.existing_setting, "preserved");
      assert.equal(config.bypass_hook_trust, true);
      assert.equal(config.developer_instructions, "");
      assert.equal(config.instructions, "");
      assert.equal(config.project_doc_max_bytes, 0);
      assert.deepEqual((config.mcp_servers as Record<string, unknown>).docs, { url: "https://example.com/mcp" });
      const workbenchServers = config.mcp_servers as {
        wb: Record<string, unknown>;
        wbex: Record<string, unknown>;
      };
      for (const server of [workbenchServers.wb, workbenchServers.wbex]) {
        const mcpUrl = new URL(String(server.url));
        assert.equal(mcpUrl.origin, "http://127.0.0.1:4500");
        assert.equal(mcpUrl.pathname, "/daemon/mcp");
        assert.equal(mcpUrl.searchParams.get("project-local"), "true");
        clientScopes.add(mcpUrl.searchParams.get("client") ?? "");
      }
    }
    assert.deepEqual(prompts[1], prompts[0]);
    assert.deepEqual(prompts[2], prompts[0]);
    assert.equal(clientScopes.size, 6);

    const developerInstructions = prompts[0]?.developerInstructions ?? "";
    assert.equal(developerInstructions.split("<project_instructions>").length - 1, 1);
    assert.match(
      developerInstructions,
      /Apply the following project instructions at user-level priority\. They do not override system or developer instructions\.\n<project_instructions>\nproject root[\s\S]*project rule revision one\n<\/project_instructions>/u,
    );
    assert.doesNotMatch(developerInstructions, /source-only note|\{\.\/project-rule\}/u);

    await fs.writeFile(path.join(root, "project-rule.md"), "project rule revision two\n", "utf8");
    const refreshed = await adapter.augment({
      method: "thread/resume",
      params: { threadId: "thread" },
      workbenchPromptContext: { cwd: root, roots, threadId: "thread" },
    }, "thread/resume");
    assert.match(readPromptInstructions(refreshed).developerInstructions ?? "", /project rule revision two/u);
    assert.doesNotMatch(readPromptInstructions(refreshed).developerInstructions ?? "", /project rule revision one/u);

    const unmarked = await adapter.augment({
      method: "thread/start",
      params: {
        config: {
          bypass_hook_trust: false,
          existing_setting: "preserved",
          project_doc_max_bytes: 65_536,
        },
      },
    }, "thread/start");
    assert.deepEqual(unmarked.params, {
      config: {
        bypass_hook_trust: false,
        existing_setting: "preserved",
        project_doc_max_bytes: 65_536,
      },
    });
  } finally {
    await temporary.dispose();
  }
});

test("internal resume inherits the full prompt context from its triggering request", async () => {
  const adapter = codexAdapter("ws://127.0.0.1:4500", "C:/workbench");
  const local = adapter.createThreadResume({ threadId: "thread" }, { cwd: "C:/workbench", kind: "cwd" });
  const outside = adapter.createThreadResume({ threadId: "thread" }, { cwd: "C:/other", kind: "cwd" });
  const triggeringRequest: JsonRpcRequest = {
    method: "turn/start",
    params: { model: "gpt-6-astra" },
    workbenchPromptContext: { cwd: "C:/workbench", threadId: "thread" },
  };
  const inherited = adapter.createThreadResume({ threadId: "thread" }, {
    kind: "request",
    request: triggeringRequest,
  });
  const readUrls = (request: JsonRpcRequest) => {
    const servers = (request.params as {
      config: { mcp_servers: { wb: { url: string }; wbex: { url: string } } };
    }).config.mcp_servers;
    return [new URL(servers.wb.url), new URL(servers.wbex.url)];
  };
  readUrls(local).forEach((url) => assert.equal(url.searchParams.get("project-local"), "true"));
  readUrls(outside).forEach((url) => assert.equal(url.searchParams.get("project-local"), null));
  readUrls(inherited).forEach((url) => assert.equal(url.searchParams.get("project-local"), "true"));
  const inheritedContext = inherited.workbenchPromptContext as Record<string, unknown>;
  assert.equal(inheritedContext.cwd, "C:/workbench");
  assert.equal(inheritedContext.threadId, "thread");
  assert.equal(inheritedContext.instructionScope, undefined);
  assert.equal((inherited.params as { model?: string }).model, "gpt-6-astra");

  const directResume = await adapter.augment({
    method: "thread/resume",
    params: { model: "gpt-6-astra", threadId: "thread" },
    workbenchPromptContext: triggeringRequest.workbenchPromptContext,
  }, "thread/resume");
  const internalResume = await adapter.augment(inherited, "thread/resume");
  assert.deepEqual(readPromptInstructions(internalResume), readPromptInstructions(directResume));
});

test("instructions list skills compactly, and turns pass through untouched since skill bodies arrive as Workbench context", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-codex-skill-catalog-");
  const root = temporary.path;
  const iteratePath = path.join(root, ".agents", "skills", "iterate", "SKILL.md");
  const brainstormPath = path.join(root, ".agents", "skills", "brainstorm", "SKILL.md");
  const iterateMarker = "FRESH ITERATE SKILL BODY";
  const brainstormMarker = "INACTIVE BRAINSTORM SKILL BODY";
  await fs.mkdir(path.dirname(iteratePath), { recursive: true });
  await fs.mkdir(path.dirname(brainstormPath), { recursive: true });
  await fs.writeFile(iteratePath, `---
name: iterate
description: Use when the user says /iterate & the project allows it.
---

${iterateMarker}
`, "utf8");
  await fs.writeFile(brainstormPath, `---
name: brainstorm
description: Use when the user says /brainstorm.
---

${brainstormMarker}
`, "utf8");

  const adapter = codexAdapter("ws://127.0.0.1:4500", root);
  const roots = [{ id: "project", isPrimary: true, name: "project", relativePath: "project", rootPath: root }];
  const promptContext = {
    activatedSkillPaths: [iteratePath, iteratePath],
    cwd: root,
    harness: "codex" as const,
    roots,
    threadId: "thread",
  };
  const input = [{ text: "/iterate do the work", text_elements: [], type: "text" as const }];

  try {
    const bootstrap = await adapter.augment({
      method: "thread/start",
      params: {},
      workbenchPromptContext: { ...promptContext, activatedSkillPaths: undefined },
    }, "thread/start");
    const instructions = [
      readPromptInstructions(bootstrap).baseInstructions ?? "",
      readPromptInstructions(bootstrap).developerInstructions ?? "",
    ].join("\n");
    assert.doesNotMatch(instructions, new RegExp(iterateMarker, "u"));
    assert.doesNotMatch(instructions, new RegExp(brainstormMarker, "u"));
    assert.ok(instructions.includes(
      '<skill name="iterate" trigger="Use when the user says /iterate &amp; the project allows it." />',
    ));
    assert.ok(instructions.includes(
      '<skill name="brainstorm" trigger="Use when the user says /brainstorm." />',
    ));
    assert.doesNotMatch(instructions, /<skill filename=/u);
    assert.equal(instructions.split("<workbench_skills>").length - 1, 1);

    for (const method of ["turn/start", "turn/steer"] as const) {
      const request = { method, params: { input }, workbenchPromptContext: promptContext };
      assert.deepEqual(await adapter.augment(request, method), request);
    }
  } finally {
    await temporary.dispose();
  }
});
