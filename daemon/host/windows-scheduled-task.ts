/*
 * Exports:
 * - WindowsScheduledTask: one current-user interactive task, its optional logon trigger and its single action.
 * - windowsTaskUser/windowsTaskName: the current user's scheduler identity and a per-user task name.
 * - quoteWindowsArgument: quote one argument for a task action's argument string.
 * - registerWindowsScheduledTask: write the task XML under the data root and register or replace the task.
 * - runWindowsScheduledTask: start a registered task on demand.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ServiceStartupCommand } from "./WorkbenchServiceStartup.ts";

export interface WindowsScheduledTask {
  name: string;
  description: string;
  user: string;
  logonTrigger: boolean;
  command: string;
  arguments: string;
  workingDirectory: string;
  /** XML file the task definition is written to before registration. */
  definitionPath: string;
}

export function windowsTaskUser() {
  return `${process.env.USERDOMAIN || os.hostname()}\\${os.userInfo().username}`;
}

export function windowsTaskName(prefix: string, user: string) {
  return `${prefix}-${createHash("sha256").update(user.toLowerCase()).digest("hex").slice(0, 16)}`;
}

export function quoteWindowsArgument(value: string) {
  return `"${value.replace(/(\\*)"/gu, "$1$1\\\"").replace(/\\+$/gu, "$&$&")}"`;
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

export async function registerWindowsScheduledTask(task: WindowsScheduledTask, run: ServiceStartupCommand) {
  const contents = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `<RegistrationInfo><Description>${xml(task.description)}</Description></RegistrationInfo>`,
    task.logonTrigger
      ? `<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(task.user)}</UserId></LogonTrigger></Triggers>`
      : "<Triggers/>",
    `<Principals><Principal id="User"><UserId>${xml(task.user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    // Without <Priority> the scheduler runs the task at 7 (below normal), level with the agent work the daemon deprioritises.
    "<Settings><Priority>4</Priority><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>",
    `<Actions Context="User"><Exec><Command>${xml(task.command)}</Command><Arguments>${xml(task.arguments)}</Arguments><WorkingDirectory>${xml(task.workingDirectory)}</WorkingDirectory></Exec></Actions>`,
    "</Task>",
  ].join("\r\n");
  await fs.mkdir(path.dirname(task.definitionPath), { recursive: true });
  await fs.writeFile(task.definitionPath, `\u{FEFF}${contents}`, "utf16le");
  // Scheduler ownership keeps the started process out of its requester's kill-on-close job.
  // A task without triggers is still available for explicit on-demand starts.
  await run("schtasks.exe", ["/Create", "/TN", task.name, "/XML", task.definitionPath, "/F"]);
}

export async function runWindowsScheduledTask(name: string, run: ServiceStartupCommand) {
  await run("schtasks.exe", ["/Run", "/TN", name]);
}
