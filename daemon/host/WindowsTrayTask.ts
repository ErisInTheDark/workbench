/*
 * Exports:
 * - WindowsTrayTaskOptions: checkout, data root, tray staging and scheduler command boundaries.
 * - default WindowsTrayTask: start the staged tray in recovery mode through a current-user scheduled task.
 */
import path from "node:path";
import type { ServiceStartupCommand } from "./WorkbenchServiceStartup.ts";
import {
  quoteWindowsArgument, registerWindowsScheduledTask, runWindowsScheduledTask, windowsTaskName, windowsTaskUser,
} from "./windows-scheduled-task.ts";

export interface WindowsTrayTaskOptions {
  root: string;
  dataRoot: string;
  /** Stage the committed tray and return the staged executable. */
  stage(): Promise<string>;
  run: ServiceStartupCommand;
}

export default class WindowsTrayTask {
  private readonly user = windowsTaskUser();
  private readonly name = windowsTaskName("WorkbenchTray", this.user);

  constructor(private readonly options: WindowsTrayTaskOptions) {}

  /** The host runs inside its supervisor's kill-on-close job, so only the scheduler can start a tray outside it. */
  async launch() {
    const root = path.resolve(this.options.root);
    await registerWindowsScheduledTask({
      name: this.name, description: "Workbench tray recovery", user: this.user, logonTrigger: false,
      command: await this.options.stage(), workingDirectory: root,
      arguments: `--workbench-root ${quoteWindowsArgument(root)} --recover`,
      definitionPath: path.join(this.options.dataRoot, "service", "tray-task.xml"),
    }, this.options.run);
    await runWindowsScheduledTask(this.name, this.options.run);
  }
}
