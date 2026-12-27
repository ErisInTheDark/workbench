/*
 * No exports. Human CLI controls independent startup, remote wake and development wake.
 */
import path from "node:path";
import recordHostEnvironment from "./host-environment-file.ts";
import WorkbenchServiceStartup from "./WorkbenchServiceStartup.ts";
import WorkbenchServiceLauncher from "./WorkbenchServiceLauncher.ts";
import setWorkbenchConnect from "./set-workbench-connect.ts";
import WorkbenchServiceClient from "../../shared/process/WorkbenchServiceClient.ts";
import resolveWorkbenchDataRoot from "../../shared/workbench-data-root.ts";
import { formatProcessLog, type ProcessLogEntry } from "../../shared/process/process-log.ts";
import { withCleanup } from "../../shared/process/with-cleanup.mjs";

async function main() {
  if (process.env.WORKBENCH_THREAD_ID?.trim() || process.env.CODEX_THREAD_ID?.trim()) {
    throw new Error("Managed threads cannot change installation service startup.");
  }
  const command = process.argv[2];
  if (!["connect", "disconnect", "wake", "status"].includes(command ?? "")) throw new Error("Usage: wb connect | wb disconnect | pnpm dev");
  const root = path.resolve(import.meta.dirname, "../..");
  const warn = (message: string) => process.stderr.write(`${message}\n`);
  // Terminal commands carry the user's shell PATH for the Linux host unit.
  try { await recordHostEnvironment(); }
  catch (error) { warn(`Workbench host PATH was not recorded: ${error instanceof Error ? error.message : String(error)}`); }
  const startup = new WorkbenchServiceStartup({ root });
  const log = (entry: ProcessLogEntry) => warn(formatProcessLog(entry));
  const launcher = new WorkbenchServiceLauncher({ root, startup, log });
  const client = new WorkbenchServiceClient({
    endpointPath: path.join(resolveWorkbenchDataRoot(), "service", "runtime.json"), log,
  });
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("Service command cancelled."));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  await withCleanup(async () => {
    await launcher.ensure(abort.signal);
    await client.start();
    if (command === "connect" || command === "disconnect") {
      await setWorkbenchConnect({
        enabled: command === "connect",
        setStartupEnabled: enabled => startup.setEnabled(enabled),
        request: (intent, signal) => client.request(intent, signal),
        signal: abort.signal,
      });
      process.stdout.write(command === "connect" ? "Workbench wake service enabled.\n" : "Workbench wake service disabled; active work is unchanged.\n");
    } else if (command === "wake") {
      await client.request({ method: "service/daemon/wake", retry: true }, abort.signal);
      process.stdout.write("Workbench daemon requested.\n");
    } else {
      process.stdout.write(`${JSON.stringify(client.getSnapshot().snapshot?.identity)}\n`);
    }
  }, async () => {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    const results = await Promise.allSettled([client.close(), launcher.close()]);
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, "Service command cleanup failed.");
  }, "Service command and its cleanup failed.");
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
