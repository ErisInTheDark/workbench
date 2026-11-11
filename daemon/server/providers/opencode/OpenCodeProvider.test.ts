/*
 * No production exports. Tests provider registration through graph behaviour rather than source shape.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import providerRegistrations from "workbench-shared/workbench/provider/provider-registrations";
import { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import OpenCodeProvider, { openCodeAccountLimits, openCodeModelOption } from "./OpenCodeProvider";
import type { CodexExecRequest } from "../codex/codex-exec-protocol";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { workbenchPowerShellExecutable } from "../../runtime/windows-powershell-runtime";

async function prepareRestrictedPwsh(context: test.TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-opencode-powershell-");
  context.after(() => temporary.dispose());
  const powerShell = workbenchPowerShellExecutable(temporary.path);
  await fs.mkdir(path.dirname(powerShell), { recursive: true });
  await fs.writeFile(powerShell, "fixture");
  const levelReads: string[] = [];
  const registrations = {
    openCodeService: {},
    openCodeThreadOperations: {},
    codexExecutor: { execute: async () => { throw new Error("prepared commands run through the exec node"); } },
    codexWindowsSandbox: { level: async (cwd: string) => {
      levelReads.push(cwd);
      return "elevated";
    } },
  };
  const instance = await OpenCodeProvider.create({ dataRootPath: temporary.path } as never, {
    get: (key: keyof typeof registrations) => registrations[key],
  } as never);
  const run = await instance.registrations!.openCodeProvider!.tools!.prepareExecution!({
    caller: { harness: "opencode", cwd: process.cwd(), threadId: WorkbenchThreadIdSchema.parse("native-owner") },
    command: ["pwsh", "-Command", "exit 7"], cwd: process.cwd(),
    permissions: { mode: "restricted", writableRoots: [process.cwd()], network: false },
  }, new AbortController().signal);
  assert.ok(run.kind === "sandboxed");
  const request: CodexExecRequest = run.request;
  return { request, powerShell, levelReads };
}

test("provider execution uses the daemon's Windows sandbox level and admitted boundaries", async context => {
  const { request, levelReads } = await prepareRestrictedPwsh(context);
  assert.deepEqual(levelReads, [process.cwd()]);
  assert.equal(request.windowsSandboxLevel, "elevated");
  assert.ok(request.permissions.type === "managed" && request.permissions.network === "restricted");
});

test("provider execution runs pwsh through the managed PowerShell", {
  skip: process.platform !== "win32" && "managed PowerShell replaces pwsh only on Windows",
}, async context => {
  const { request, powerShell } = await prepareRestrictedPwsh(context);
  assert.equal(request.command[0], powerShell);
});

test("installs OpenCode under its graph provider registration", () => {
  assert.equal(providerRegistrations.opencode, "openCodeProvider");
});

const goQuota = {
  ok: true as const,
  quota: {
    accountFingerprint: "a".repeat(32), accountLabel: "go@example.com", observedAt: 1,
    windows: {
      rolling: { percent: 12, resetsAt: 1_000, status: "ok" },
      weekly: { percent: 34, resetsAt: 2_000, status: "ok" },
      monthly: { percent: 56, resetsAt: 3_000, status: "limited" },
    },
  },
};
const commandCodeQuota = {
  ok: true as const,
  quota: {
    accountFingerprint: "b".repeat(32), accountLabel: "eris", observedAt: 1, stale: false, plan: "pro", limited: true,
    fiveHour: { usedPercent: 100, resetsAt: 4_000 }, weekly: null, monthly: { usedPercent: 25, renewsAt: 9_000, periodMins: 44_640 },
    purchasedCredits: 12.5,
  },
};
const disconnected = { ok: false as const, error: { kind: "credential" as const, message: "Command Code has no available credential." } };

test("Go and Command Code limits stay separate sources, each with its own account", () => {
  const limits = openCodeAccountLimits({ go: goQuota, commandCode: commandCodeQuota });
  const go = WorkbenchAccountLimits.select(limits, { model: "opencode-go/kimi" });
  const commandCode = WorkbenchAccountLimits.select(limits, { model: "commandcode/claude-sonnet-5-5" });
  assert.equal(go?.rateLimits.tertiary?.windowDurationMins, 43_200);
  assert.equal(go?.identity?.fingerprint, "a".repeat(32));
  assert.equal(commandCode?.identity?.fingerprint, "b".repeat(32));
  assert.deepEqual(commandCode?.rateLimits.tertiary, { usedPercent: 25, windowDurationMins: 44_640, resetsAt: 9, label: "Monthly" });
  assert.equal(commandCode?.rateLimits.credits?.balance, "12.50");
  assert.equal(commandCode?.rateLimits.secondary, null, "an unknown window is absent, not 0%");
  assert.equal(limits.rateLimits.limitId, "opencode-go", "callers that cannot name a model keep Go");
});

test("one source failing or disconnected leaves the other source working", () => {
  const goOnly = openCodeAccountLimits({ go: goQuota, commandCode: disconnected });
  assert.deepEqual(Object.keys(goOnly.rateLimitsByLimitId ?? {}), ["opencode-go"]);
  assert.equal(WorkbenchAccountLimits.select(goOnly, { model: "commandcode/model" }), null);
  const commandCodeOnly = openCodeAccountLimits({
    go: { ok: false, error: { kind: "request", message: "OpenCode Go usage request failed." } }, commandCode: commandCodeQuota,
  });
  assert.equal(commandCodeOnly.rateLimits.limitId, "commandcode");
  assert.equal(commandCodeOnly.identity?.fingerprint, "b".repeat(32));
  assert.throws(() => openCodeAccountLimits({ go: disconnected, commandCode: disconnected }), /no available credential/u);
});

test("publishes native OpenCode context as a configurable Workbench range", () => {
  const option = openCodeModelOption({
    id: "opencode-go/model",
    providerID: "opencode-go",
    modelID: "model",
    name: "Model",
    family: "family",
    enabled: true,
    status: "active",
    variants: [],
    capabilities: { input: ["text"], output: ["text"], tools: true },
    limit: { context: 200_000, output: 32_000 },
  }, "opencode-go/model");

  assert.equal(option.maxContextWindowTokens, 200_000);
  assert.deepEqual(option.contextWindow, {
    defaultTokens: 200_000,
    minimumTokens: 51_000,
    maximumTokens: 200_000,
  });
  assert.equal(option.isDefault, true);
});
