/*
 * Exports:
 * - default WorkbenchInstructionsNode: hold live claims' unaccepted instruction edits back from agents, mirror bundled
 *   instructions and consume retired files once through durable tombstones.
 */
import { setInstructionDraftReader } from "../lib/workbench/instructions/instruction-drafts";
import {
  ensureWorkbenchInstructionSourceFiles,
  readWorkbenchInstructionTombstones,
} from "../lib/workbench/instructions/instruction-source";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import ReloadableNode from "../runtime/ReloadableNode";
import WorkbenchInstructionTombstoneController from "./WorkbenchInstructionTombstoneController";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (_context, build) => {
    const tombstones = new WorkbenchInstructionTombstoneController({ database: build.get("database") });
    const gitArc = build.get("gitArc");
    let disconnectDrafts: (() => void) | null = null;
    return {
      dispose: () => { disconnectDrafts?.(); },
      registrations: {},
      start: async () => {
        disconnectDrafts = setInstructionDraftReader(async folder => await gitArc.readAcceptedHeldFiles(folder));
        await ensureWorkbenchInstructionSourceFiles();
        await tombstones.consume(await readWorkbenchInstructionTombstones());
      },
    };
  },
  description: "Hold claimed instruction drafts back, mirror bundled Workbench instructions and consume new retirement tombstones.",
  lifecycle: "atomic",
  provides: [],
  requires: ["database", "gitArc"],
  safeAll: false,
  scope: "server:instructions",
  assets: [
    "instructions/**/*.md",
    "instructions/**/*.md.tombstone",
  ].join("\n"),
});
