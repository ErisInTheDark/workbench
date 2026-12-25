/*
 * Exports:
 * - WindowsServiceStartup (default): owns a current-user scheduled host task outside the app's job.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "workbench-shared/schema";
import NativeArtifactStage, { type NativeArtifactStager } from "../../shared/process/NativeArtifactStage.ts";
import resolveWorkbenchDataRoot from "../../shared/workbench-data-root.ts";
import type { ServiceStartupAdapter, ServiceStartupCommand, ServiceStartupOptions, ServiceStartupStatus } from "./WorkbenchServiceStartup.ts";
import {
  quoteWindowsArgument, registerWindowsScheduledTask, runWindowsScheduledTask, windowsTaskName, windowsTaskUser,
} from "./windows-scheduled-task.ts";

export default class WindowsServiceStartup implements ServiceStartupAdapter {
  private readonly user = windowsTaskUser();
  private readonly taskName = windowsTaskName("WorkbenchHost", this.user);

  constructor(private readonly options: ServiceStartupOptions & {
    home: string; nodePath: string; run: ServiceStartupCommand; stage?: NativeArtifactStager;
  }) {}

  async configure(enabled?: boolean) {
    const root = path.resolve(this.options.root);
    const dataRoot = this.options.dataRoot ?? resolveWorkbenchDataRoot();
    const committed = path.join(root, "daemon/host/bin", `windows-${process.arch}`, "workbench-daemon-host.exe");
    try { await fs.access(committed); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error(`Workbench host binary is missing. Run pnpm build:host from ${root}, then retry.`, { cause: error });
    }
    const launcher = await (this.options.stage ?? new NativeArtifactStage({ runtimeRoot: dataRoot }))
      .stage({ label: "host", executable: committed });
    if (enabled === undefined) {
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$taskError = @()",
        `$task = Get-ScheduledTask -TaskName '${this.taskName}' -ErrorAction SilentlyContinue -ErrorVariable taskError`,
        "foreach ($failure in $taskError) { if ($failure.CategoryInfo.Category -ne 'ObjectNotFound') { throw $failure } }",
        "if ($null -eq $task) { @{ enabled = $false } | ConvertTo-Json -Compress }",
        "else { @{ enabled = [bool](@($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $_.Enabled }).Count) } | ConvertTo-Json -Compress }",
      ].join("\n");
      const output = await this.options.run("powershell.exe", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
      ]);
      enabled = z.object({ enabled: z.boolean() }).parse(JSON.parse(output)).enabled;
    }
    // Scheduler ownership prevents the host inheriting the app's kill-on-close job.
    await registerWindowsScheduledTask({
      name: this.taskName, description: "Workbench daemon host", user: this.user, logonTrigger: enabled,
      command: launcher, workingDirectory: root,
      arguments: [root, this.options.nodePath, dataRoot].map(quoteWindowsArgument).join(" "),
      definitionPath: path.join(dataRoot, "service", "startup-task.xml"),
    }, this.options.run);
  }

  async start() {
    await runWindowsScheduledTask(this.taskName, this.options.run);
  }

  async status(): Promise<ServiceStartupStatus> {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$task = Get-ScheduledTask -TaskName '${this.taskName}'`,
      "$info = $task | Get-ScheduledTaskInfo",
      "@{ state = $task.State.ToString(); generation = $info.LastRunTime.Ticks.ToString(); result = $info.LastTaskResult.ToString() } | ConvertTo-Json -Compress",
    ].join("\n");
    const output = await this.options.run("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ]);
    const value = z.object({ state: z.string(), generation: z.string(), result: z.string() }).parse(JSON.parse(output));
    return {
      generation: value.generation,
      phase: value.state === "Running" ? "running" : value.state === "Queued" ? "starting" : "stopped",
      result: value.result,
    };
  }
}
