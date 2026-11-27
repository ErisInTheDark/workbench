/*
 * Exports:
 * - prepareWorkbenchShellExecution: translate shell tool input into one host-shell command for Workbench admission
 *   (pwsh on Windows, $SHELL elsewhere).
 * - withPwshExitStatus: make a `pwsh … -Command <script>` exit with its last failing native command's code instead of 1.
 */
import path from "node:path";

import {
  WorkbenchShellInputSchema,
  type WorkbenchShell,
} from "workbench-shared/workbench/commands/workbench-shell-command";
import { UserAvailability } from "workbench-shared/workbench/thread/user-availability";

function readPosixShell(executable: string): WorkbenchShell {
  const shell = path.basename(executable).toLowerCase();
  switch (shell) {
    case "bash":
    case "fish":
    case "sh":
    case "zsh":
      return shell;
    default:
      return "shell";
  }
}

/** Windows names plain `pwsh`; the provider's sandbox preparation substitutes its managed executable. */
function hostShellCommand(command: string, login: boolean, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) {
  if (platform === "win32") {
    return {
      command: ["pwsh", ...(login ? [] : ["-NoProfile"]), "-Command", command],
      shell: "pwsh" as const,
    };
  }
  const executable = environment.SHELL?.trim() || "/bin/sh";
  return {
    command: [executable, login ? "-lc" : "-c", command],
    shell: readPosixShell(executable),
  };
}

/**
 * `-Command` exits 1 for any failed last statement, hiding a native command's own code. The epilogue sits on its own line so a
 * trailing comment cannot swallow it, and a script's own `exit` still wins. Other commands run unchanged.
 */
const PWSH_EXIT_STATUS_EPILOGUE = "\nif (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }";

export function withPwshExitStatus(argv: readonly string[]): string[] {
  const executable = path.basename(argv[0] ?? "").toLowerCase();
  if ((executable !== "pwsh" && executable !== "pwsh.exe") || argv.length < 3 || argv.at(-2)?.toLowerCase() !== "-command") return [...argv];
  return [...argv.slice(0, -1), `${argv.at(-1)}${PWSH_EXIT_STATUS_EPILOGUE}`];
}

export function prepareWorkbenchShellExecution(
  input: object,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const request = WorkbenchShellInputSchema.parse(input);
  const commandCwd = request.workdir ? path.resolve(cwd, request.workdir) : cwd;
  const shell = hostShellCommand(request.command, request.login ?? true, platform, environment);
  return {
    command: shell.command,
    cwd: commandCwd,
    shell: shell.shell,
    outsideSandbox: request.outside_sandbox === true,
    ...(request.justification === undefined ? {} : { justification: request.justification }),
    ...UserAvailability.body(request),
    ...(request.timeout_ms === undefined ? {} : { timeoutMs: request.timeout_ms }),
    ...(request.expensive ? { expensive: true } : {}),
  };
}
