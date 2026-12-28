/*
 * No production exports. Node tests protect the production graph's parent-owned declarations, shared-child identity and process-only
 * provider harness ownership.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { createGitignoreMatcher } from "workbench-shared/source-pattern-matcher";

import { createReloadableNodeModuleLoader } from "./reloadable-node-loader";
import ReloadableNode from "./runtime/ReloadableNode";
import ReloadableNodeHost from "workbench-shared/reload/ReloadableNodeHost";
import {
  DAEMON_PROCESS_REQUIRED_REGISTRATIONS,
  type DaemonProcessContext,
} from "./daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "./daemon-runtime-objects";

type Node = ReloadableNode<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>;
const graph = createReloadableNodeModuleLoader<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>().load();

function readReloadNodeSourceState() {
  // Exercise production source declarations through the real host without constructing services.
  const copies = new Map<Node, ReloadableNode<null, object, never>>();
  const copy = (node: Node): ReloadableNode<null, object, never> => {
    const existing = copies.get(node);
    if (existing) return existing;
    const result = ReloadableNode.define<null, object, never>()({
      ...node,
      children: node.children.map(copy),
      provides: [] as const,
      requires: [] as const,
      create: () => ({ registrations: {}, start() {}, dispose() {} }),
    });
    copies.set(node, result);
    return result;
  };
  const sources = { ...graph, roots: graph.roots.map(copy) };
  return new ReloadableNodeHost(null, { load: () => sources, reload: () => sources }, {
    topologyScope: "server:topology",
    processScopes: [{
      descriptor: { scope: "server:process", access: "operator", description: "Process", destructive: true, safeAll: false },
      assets: "",
    }],
  }).getSourceState();
}

function flattenParents(roots: readonly Node[]) {
  const nodes = new Map<string, Node>();
  const parents = new Map<string, Set<string>>();
  const visit = (node: Node, parent: string | null) => {
    const existing = nodes.get(node.scope);
    if (existing) assert.equal(existing, node, `${node.scope} must be one shared node object`);
    else nodes.set(node.scope, node);
    if (parent) {
      const current = parents.get(node.scope) ?? new Set<string>();
      current.add(parent);
      parents.set(node.scope, current);
    }
    if (!existing) for (const child of node.children) visit(child, node.scope);
  };
  for (const root of roots) visit(root, null);
  return { nodes, parents };
}

test("the root knows only direct roots and parents declare every dependant", () => {
  for (const root of graph.roots) assert.equal(root.requires.length, 0, `${root.scope} requires an absent parent`);
  const { nodes, parents } = flattenParents(graph.roots);

  assert.deepEqual([...parents.get("server:core")!].sort(), ["server:database", "server:leases", "server:turns"]);
  assert.equal(parents.get("server:update")!.has("server:leases"), true);
  assert.equal(parents.has("server:cli"), false);
  assert.deepEqual(nodes.get("server:cli")!.provides, []);
  assert.deepEqual(nodes.get("server:cli")!.requires, []);
  assert.deepEqual(
    [...parents.get("server:commands")!].sort(),
    ["server:codex/tools", "server:core", "server:database", "server:repo", "server:turns", "server:web"],
  );
  assert.deepEqual([...parents.get("server:mcp")!].sort(), ["server:commands", "server:core", "server:database", "server:repo", "server:topology", "server:turns"]);
  assert.deepEqual([...parents.get("server:repo")!], ["server:turns"]);
  assert.deepEqual(nodes.get("server:repo")!.requires, []);
  assert.deepEqual([...parents.get("server:codex")!].sort(), ["harness:codex", "server:codex/configuration", "server:codex/instructions", "server:codex/lifecycle", "server:core", "server:database", "server:turns"]);
  assert.deepEqual([...parents.get("server:codex/instructions")!].sort(), ["server:core", "server:database"]);
  assert.deepEqual([...parents.get("server:browse")!].sort(), ["server:core", "server:database"]);
  assert.deepEqual([...parents.get("server:websocket")!].sort(), ["server:core", "server:database", "server:language", "server:repo", "server:turns", "server:update", "server:voice"]);
  assert.deepEqual([...parents.get("server:voice")!], ["server:core"]);
  assert.deepEqual(nodes.get("server:voice")!.requires, ["voiceSettings"]);
  assert.deepEqual([...parents.get("server:instructions")!].sort(), ["server:core", "server:database"]);
  assert.equal(nodes.get("server:websocket")!.requires.includes("stats"), true);
  assert.deepEqual([...parents.get("harness:codex")!].sort(), ["server:codex/lifecycle", "server:codex/runtime"]);
  assert.equal(parents.has("harness:claude"), false);
  assert.equal(parents.get("server:claude")!.has("harness:claude"), true);
  assert.equal(nodes.get("server:turns")!.lifecycle, "handoff");
  assert.deepEqual({
    lifecycle: nodes.get("server:database")!.lifecycle,
    provides: nodes.get("server:database")!.provides,
  }, {
    lifecycle: "handoff",
    provides: ["database", "commandApprovals", "threadIdentity", "transcriptIdentity", "transcript"],
  });
  assert.deepEqual({
    lifecycle: nodes.get("server:codex/instructions")!.lifecycle,
    provides: nodes.get("server:codex/instructions")!.provides,
  }, {
    lifecycle: "atomic",
    provides: ["codexInstructions"],
  });
});

test("every child requirement is registered by one of its direct parents", () => {
  const { nodes, parents } = flattenParents(graph.roots);
  for (const node of nodes.values()) {
    const parentRegistrations = new Set([...(parents.get(node.scope) ?? [])].flatMap((scope) => nodes.get(scope)!.provides));
    for (const requirement of node.requires) {
      assert.equal(parentRegistrations.has(requirement), true, `${node.scope} requires ${String(requirement)} from no direct parent`);
    }
  }
});

test("tool and shell-runner reloads preserve the executor kernel, whose replacement owns their dependant closure", () => {
  const { dependantClosure, descriptors } = readReloadNodeSourceState();
  const catalog = new Map(descriptors.map((descriptor) => [descriptor.scope, descriptor]));
  const tools = dependantClosure(["server:codex/tools"]);
  const shell = dependantClosure(["server:commands/shell"]);
  const execution = dependantClosure(["server:commands/exec"]);
  assert.deepEqual({
    executionIncludesDefinition: execution.includes("server:codex/def"),
    executionIncludesHarness: execution.includes("harness:codex"),
    executionIncludesProcess: execution.includes("server:process"),
    executionIncludesShell: execution.includes("server:commands/shell"),
    executionIncludesTools: execution.includes("server:codex/tools"),
    executionIncludesVoice: execution.includes("server:voice"),
    shellIncludesExecutor: shell.includes("server:commands/exec"),
    shellIncludesHarness: shell.includes("harness:codex") || shell.includes("harness:claude"),
    toolsIncludesExecutor: tools.includes("server:commands/exec"),
    toolsIncludesHarness: tools.includes("harness:codex"),
    toolsIncludesVoice: tools.includes("server:voice"),
  }, {
    executionIncludesDefinition: true,
    executionIncludesHarness: false,
    executionIncludesProcess: false,
    executionIncludesShell: true,
    executionIncludesTools: true,
    executionIncludesVoice: false,
    shellIncludesExecutor: false,
    shellIncludesHarness: false,
    toolsIncludesExecutor: false,
    toolsIncludesHarness: false,
    toolsIncludesVoice: false,
  });
  // The executor kernel owns the sandbox process, so replacing it interrupts running shell commands.
  assert.equal(catalog.get("server:commands/exec")!.destructive, true);
  assert.equal(catalog.get("server:commands/exec")!.safeAll, false);
  assert.equal(catalog.get("server:commands/shell")!.safeAll, true);
  assert.notEqual(catalog.get("server:commands/shell")!.destructive, true);
});

test("reloading a non-destructive scope never replaces a destructive one", () => {
  const { dependantClosure, descriptors } = readReloadNodeSourceState();
  const destructive = new Set(descriptors.filter((descriptor) => descriptor.destructive).map(({ scope }) => scope));
  for (const { scope } of descriptors) {
    if (destructive.has(scope)) continue;
    const reached = dependantClosure([scope]).filter((dependant) => destructive.has(dependant));
    assert.deepEqual(reached, [], `${scope} reload would restart ${reached.join(", ")}`);
  }
});

test("provider configuration reload owns its definition without acquiring the harness", () => {
  const { parents } = flattenParents(graph.roots);
  assert.deepEqual([...parents.get("server:codex/configuration")!], ["server:database"]);
  const { dependantClosure } = readReloadNodeSourceState();
  assert.deepEqual(new Set(dependantClosure(["server:codex/def"])), new Set(["server:codex/def"]));
  const configurationClosure = dependantClosure(["server:codex/configuration"]);
  assert.equal(configurationClosure.includes("server:codex/def"), true);
  assert.equal(configurationClosure.includes("harness:codex"), false);
  assert.equal(configurationClosure.includes("server:core"), false);
});

test("the production graph provides every registration consumed by the process shell", () => {
  const { nodes } = flattenParents(graph.roots);
  const provided = new Set([...nodes.values()].flatMap(({ provides }) => provides));
  for (const registration of DAEMON_PROCESS_REQUIRED_REGISTRATIONS) {
    assert.equal(provided.has(registration), true, `the process shell requires unprovided ${registration}`);
  }
});

test("loaded modules and hostile boundaries generate narrow source ownership without mapping test files", () => {
  const descriptors = new Map(readReloadNodeSourceState().descriptors.map((descriptor) => [descriptor.scope, descriptor]));
  const owners = (sourcePath: string) => [...descriptors.values()]
    .filter(({ boundaryPatterns, paths }) => (
      paths.includes(sourcePath)
      || createGitignoreMatcher((boundaryPatterns ?? []).join("\n")).matches(sourcePath)
    ))
    .map(({ scope }) => scope)
    .sort();

  assert.deepEqual(owners("daemon/server/core/WorkbenchCoreNode.ts"), ["server:core", "server:topology"]);
  assert.equal(descriptors.get("server:core")!.paths.includes("daemon/server/git/WorkbenchGitArcFeature.ts"), true);
  assert.equal(descriptors.get("server:core")!.paths.includes("daemon/server/stats/WorkbenchStatsController.ts"), true);
  assert.equal(descriptors.get("server:commands")!.paths.includes("daemon/server/agent/WorkbenchAgentCommandController.ts"), true);
  assert.deepEqual(owners("wb"), ["server:cli"]);
  assert.deepEqual(owners("daemon/server/agent/WorkbenchAgentCliEnvironment.ts"), ["server:cli"]);
  assert.deepEqual(owners("daemon/launcher/bin/windows-x64/wb.exe"), ["server:cli"]);
  assert.deepEqual(owners("daemon/launcher/bin/manifest.json"), ["server:cli"]);
  assert.deepEqual(owners("instructions/wb/mechanics/git.md"), ["server:instructions"]);
  // Out-of-process entries own their static import closure.
  assert.deepEqual(owners("daemon/server/database/workbench-database-worker.ts"), ["server:database"]);
  assert.deepEqual(owners("daemon/server/lib/workbench/browse/run-browse-daemon.mjs"), ["server:browse"]);
  assert.deepEqual(owners("daemon/server/providers/opencode/workbench-plugin/OpenCodeSseTap.ts"), ["harness:opencode"]);
  assert.deepEqual(owners("daemon/server/database/WorkbenchDatabaseController.ts"), ["server:database"]);
  assert.deepEqual(owners("daemon/server/providers/codex/WorkbenchCodexInstructionAdapter.ts"), ["server:codex/instructions"]);
  assert.deepEqual(
    owners("daemon/server/database/transcript/WorkbenchTranscriptRepository.ts"),
    ["server:database"],
  );
  assert.deepEqual(owners("daemon/server/database/stats/WorkbenchStatsRepository.ts"), ["server:database"]);
  assert.deepEqual(owners("daemon/server/database/stats/WorkbenchUsageStatsRepository.ts"), ["server:database"]);
  assert.deepEqual(owners("daemon/server/database/stats/WorkbenchClaimStatsRepository.ts"), ["server:database"]);
  assert.deepEqual(owners("daemon/server/agent/WorkbenchClaimStatsController.ts"), ["server:commands"]);
  assert.deepEqual(owners("shared/workbench/stats/workbench-stats-contract.ts"), [
    "server:codex/instructions", "server:commands", "server:core", "server:database", "server:mcp", "server:websocket",
  ]);
  assert.deepEqual(
    owners("daemon/server/lib/workbench/database/schema/codex-sandbox-network-schema.ts"),
    ["server:codex/configuration", "server:database"],
  );
  assert.equal(descriptors.get("server:commands")!.paths.some((sourcePath) => sourcePath.endsWith(".test.ts")), false);
  assert.equal(descriptors.get("server:process")!.paths.includes("daemon/server/core/WorkbenchCoreNode.ts"), false);
});

/** Shared process and reload plumbing any provider harness may own. */
const HARNESS_PLUMBING = [
  "daemon/server/runtime/ReloadableNode.ts",
  "shared/process/abandon-on-abort.ts",
  "shared/process/process-log.ts",
  "shared/process/terminal-style.ts",
  "shared/reload/ReloadableNode.ts",
];

/** Process lifetime only: spawning, I/O, process environment and disposal. Grow only deliberately. */
const HARNESS_FILES: Readonly<Record<string, readonly string[]>> = {
  "harness:antigravity": [
    "daemon/server/LinuxProcessGroupRetirement.ts",
    "daemon/server/process-helpers.ts",
    "daemon/server/providers/antigravity/AntigravitySessionHost.ts",
    "daemon/server/providers/antigravity/AntigravitySessionNode.ts",
    "daemon/server/providers/antigravity/acp-wire.ts",
  ],
  "harness:claude": [
    "daemon/server/LinuxProcessGroupRetirement.ts",
    "daemon/server/process-helpers.ts",
    "daemon/server/providers/claude/ClaudeConfigView.ts",
    "daemon/server/providers/claude/ClaudeSessionHost.ts",
    "daemon/server/providers/claude/ClaudeSessionNode.ts",
  ],
  "harness:codex": [
    "daemon/server/LinuxProcessGroupRetirement.ts",
    "daemon/server/process-helpers.ts",
    "daemon/server/providers/codex/CodexAppServer.ts",
    "daemon/server/providers/codex/CodexAppServerNode.ts",
    "daemon/server/providers/codex/CodexAppServerRuntime.ts",
  ],
  // The Workbench plugin runs inside the OpenCode process, so its code is that process's code.
  "harness:opencode": [
    "daemon/server/agent/workbench-user-message-tool.ts",
    "daemon/server/lib/managed-npm-install.ts",
    "daemon/server/lib/workbench/WorkbenchTemporaryDirectory.ts",
    "daemon/server/providers/opencode/OpenCodeServiceController.ts",
    "daemon/server/providers/opencode/OpenCodeServiceNode.ts",
    "daemon/server/providers/opencode/opencode-workbench-rpc.ts",
    "daemon/server/providers/opencode/workbench-plugin/OpenCodeCompanionToolsController.ts",
    "daemon/server/providers/opencode/workbench-plugin/OpenCodeFileEvidenceController.ts",
    "daemon/server/providers/opencode/workbench-plugin/OpenCodePatchStreamController.ts",
    "daemon/server/providers/opencode/workbench-plugin/OpenCodeSseTap.ts",
    "daemon/server/providers/opencode/workbench-plugin/OpenCodeStreamCutController.ts",
    "daemon/server/providers/opencode/workbench-plugin/index.ts",
    "daemon/server/providers/opencode/workbench-plugin/open-code-commentary-tool.ts",
    "daemon/server/providers/opencode/workbench-plugin/open-code-content-diff.ts",
    "daemon/server/providers/opencode/workbench-plugin/open-code-end-turn-tool.ts",
    "daemon/server/providers/opencode/workbench-plugin/open-code-patch-preview.ts",
    "daemon/server/providers/opencode/workbench-plugin/open-code-stream-cut.ts",
    "daemon/server/providers/opencode/workbench-plugin/open-code-tool-stream.ts",
    "daemon/server/providers/opencode/workbench-plugin/opendesign/OpenDesignGoController.ts",
    "daemon/server/providers/opencode/workbench-plugin/opendesign/opendesign-catalogue.ts",
    "daemon/server/providers/opencode/workbench-plugin/opendesign/opendesign-device-sign-in.ts",
    "daemon/server/providers/opencode/workbench-plugin/quota/CommandCodeQuotaController.ts",
    "daemon/server/providers/opencode/workbench-plugin/quota/command-code-billing.ts",
    "daemon/server/providers/opencode/workbench-plugin/quota/opencode-go-quota.ts",
    "daemon/server/providers/opencode/workbench-plugin/quota/opendesign-go-quota.ts",
    "daemon/server/providers/opencode/workbench-plugin/quota/provider-credential.ts",
    "daemon/server/providers/opencode/workbench-plugin/quota/synthetic-quota.ts",
    "daemon/server/providers/provider-account-fingerprint.ts",
    "daemon/server/providers/provider-runtimes.ts",
    "package/workbench-daemon.d.mts",
    "package/workbench-data-root.d.mts",
    "package/workbench-data-root.mjs",
    "shared/WorkbenchTemporaryDirectory.ts",
    "shared/http/workbench-daemon-endpoint.ts",
    "shared/process/with-cleanup.d.mts",
    "shared/process/workbench-daemon-endpoint.ts",
    "shared/project-root.ts",
    "shared/schema/SchemaNode.ts",
    "shared/schema/index.ts",
    "shared/schema/schema-compiler.ts",
    "shared/schema/schema-shadow.ts",
    "shared/schema/schema-zod.ts",
    "shared/schema/z.ts",
    "shared/workbench-data-root.ts",
    "shared/workbench/commands/workbench-tool-audience.ts",
    "shared/workbench/provider/provider-runtime.ts",
    "shared/workbench/thread/tool-patch-preview.ts",
    "shared/workbench/zod-schema-conformer.ts",
  ],
};

test("provider harnesses own only process lifetime, so editing policy never restarts live agent processes", () => {
  const descriptors = new Map(readReloadNodeSourceState().descriptors.map((descriptor) => [descriptor.scope, descriptor]));
  const owned = Object.fromEntries(Object.keys(HARNESS_FILES).map(scope => [
    scope, descriptors.get(scope)!.paths.filter(sourcePath => !sourcePath.endsWith(".test.ts") && !HARNESS_PLUMBING.includes(sourcePath)).sort(),
  ]));
  assert.deepEqual(owned, HARNESS_FILES,
    "Route policy through the attached reloadable generation (docs/invariants/hot-reload.md); grow a harness only with process lifetime.");
});

test("server branch and topology closures never acquire harness roots", () => {
  const { dependantClosure, descriptors } = readReloadNodeSourceState();
  const catalog = new Map(descriptors.map((descriptor) => [descriptor.scope, descriptor]));
  for (const scope of [
    "server:turns", "server:database", "server:core", "server:topology", "server:instructions", "server:codex/instructions",
    "server:claude", "server:claude/def", "server:antigravity", "server:antigravity/def",
  ] as const) {
    const closure = dependantClosure([scope]);
    assert.equal(closure.includes("harness:codex"), false, `${scope} must preserve the Codex harness root`);
    assert.equal(closure.includes("harness:claude"), false, `${scope} must preserve live Claude sessions`);
    assert.equal(closure.includes("harness:antigravity"), false, `${scope} must preserve live agy processes`);
    assert.equal(closure.includes("server:process"), false, `${scope} must not become a process restart`);
  }
  assert.equal(catalog.get("harness:codex")!.destructive, true);
  assert.equal(catalog.get("harness:claude")!.destructive, true);
  assert.equal(catalog.get("harness:claude")!.safeAll, false);
  assert.equal(catalog.get("harness:antigravity")!.destructive, true);
  assert.equal(catalog.get("harness:antigravity")!.safeAll, false);
  assert.equal(catalog.get("server:process")!.destructive, true);
  assert.deepEqual(
    dependantClosure(["server:process"]),
    descriptors.map(({ scope }) => scope),
  );
});

test("CLI shim reload stays isolated from domain and provider nodes", () => {
  const { dependantClosure, descriptors } = readReloadNodeSourceState();
  const catalog = new Map(descriptors.map((descriptor) => [descriptor.scope, descriptor]));
  assert.deepEqual(dependantClosure(["server:cli"]), ["server:cli"]);
  assert.equal(catalog.get("server:cli")!.safeAll, true);
  assert.notEqual(catalog.get("server:cli")!.destructive, true);
});
