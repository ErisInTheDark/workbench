/* No exports. Protect the upgrade failure text users act on: it names what blocks Git's installer, never winget's log-path line. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { describeWingetFailure } from "./winget-git-upgrade";

const LOG_LINE = "Installer log is available at: C:\\Users\\me\\AppData\\Local\\Packages\\DiagOutputDir\\Git.Git.log";

test("a Git installer blocked by running Git programs names them, counted, so the user knows what to close", () => {
  const log = [
    "2026-12-06 22:41:25.292   Defaulting to Cancel for suppressed message box (Retry/Cancel):",
    "                          The following process(es) use Git for Windows:",
    "                          ",
    "                          bash.exe (PID 21596)",
    "                          bash.exe (PID 20132)",
    "                          sh.exe (PID 24300)",
    "                          bash.exe (PID 33220)",
    "                          ",
    "                          Please terminate those processes and retry.",
    "2026-12-06 22:41:25.292   Failed to proceed to next wizard page; aborting.",
  ].join("\r\n");
  assert.equal(describeWingetFailure(`Installer failed with exit code: 1\r\n${LOG_LINE}\r\n`, log),
    "Close the programs using Git first (bash.exe x3, sh.exe), then Retry.");
});

test("other failures report winget's own reason rather than where its log lives", () => {
  assert.equal(describeWingetFailure(`  -\r  \\\r  |\r\nInstaller failed with exit code: 1603\r\n${LOG_LINE}\r\n`, "Log closed."),
    "Installer failed with exit code: 1603");
  assert.equal(describeWingetFailure("No installed package found matching input criteria.\r\n", null),
    "No installed package found matching input criteria.");
});
