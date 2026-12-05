/*
 * Exports:
 * - WorkbenchThreadWorkflowSettingsPorts: settings storage, transcript conversion, the daemon's tool ids and agent notices.
 * - default WorkbenchThreadWorkflowSettings: own a thread's process documents and tool guards: convert a thread whose settings
 *   predate storage from its transcript on first touch, and drop guard tool ids no call can match anymore, telling the agent the
 *   full guard once.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { ThreadToolGuard, ThreadWorkflowSettings } from "workbench-shared/workbench/thread/workflow-modes";
import type { ThreadWorkflowSettingsCommand, ThreadWorkflowSettingsResult } from "../database/thread-state/WorkbenchThreadWorkflowSettingsStore";
import { describeUnguardableToolId } from "../lib/workbench/commands/thread-state-command-definition";

export interface WorkbenchThreadWorkflowSettingsPorts {
  store(command: ThreadWorkflowSettingsCommand): Promise<ThreadWorkflowSettingsResult>;
  /** What the thread's transcript last set, for a thread with nothing stored yet. */
  readLegacy(threadId: string): Promise<ThreadWorkflowSettings>;
  /** Every Workbench tool id the daemon serves now; throws while that cannot be read, which leaves guards untouched. */
  readKnownToolIds(): Promise<ReadonlySet<string>>;
  notify(threadId: string, text: string): Promise<void>;
  log: ProcessLogPort;
  now?(): number;
}

interface DroppedGuard {
  guard: ThreadToolGuard;
  problems: readonly string[];
}

const NOTICE = "Notice: Workbench dropped tool ids from this thread's guards that no call can match anymore, so those checks stopped running. "
  + "Fix and re-register what you still need with thread_state guards; it replaces the whole list.";

function describeDropped(dropped: readonly DroppedGuard[]) {
  return [NOTICE, ...dropped.map(({ guard, problems }) => (
    `- guard \`${guard.command}\` on ${guard.tools.join(", ")}: dropped ${problems.join(" ")}`
  ))].join("\n");
}

export default class WorkbenchThreadWorkflowSettings {
  constructor(private readonly ports: WorkbenchThreadWorkflowSettingsPorts) {}

  async readProcessDocuments(threadId: string) {
    return (await this.#stored(threadId)).processDocuments;
  }

  /** The guards that still match calls; reading prunes the rest from storage. */
  async readGuards(threadId: string) {
    return await this.#prune(threadId, (await this.#stored(threadId)).guards);
  }

  /** Converts first, so a write naming one list never loses the other the transcript still holds. */
  async write(threadId: string, change: { processDocuments?: readonly string[]; guards?: readonly ThreadToolGuard[] }) {
    await this.#stored(threadId);
    await this.ports.store({ kind: "write", threadId, ...change, at: this.#now() });
  }

  async #stored(threadId: string): Promise<ThreadWorkflowSettings> {
    const read = await this.ports.store({ kind: "read", threadId });
    if (read.settings) return read.settings;
    const seeded = await this.ports.store({ kind: "seed", threadId, settings: await this.ports.readLegacy(threadId), at: this.#now() });
    return seeded.settings ?? { processDocuments: [], guards: [] };
  }

  async #prune(threadId: string, guards: readonly ThreadToolGuard[]) {
    if (!guards.length) return guards;
    let known: ReadonlySet<string>;
    try { known = await this.ports.readKnownToolIds(); } catch { return guards; }
    const checked = guards.map(guard => ({
      guard,
      problems: guard.tools.flatMap(tool => describeUnguardableToolId(tool, known) ?? []),
      kept: guard.tools.filter(tool => describeUnguardableToolId(tool, known) === null),
    }));
    const dropped = checked.filter(entry => entry.problems.length);
    if (!dropped.length) return guards;
    const next = checked.flatMap(({ guard, kept }) => kept.length ? [{ ...guard, tools: kept }] : []);
    const result = await this.ports.store({ kind: "replaceGuards", threadId, expected: guards, next, at: this.#now() });
    // Only the caller whose replacement applied tells the agent, so racing reads notify once.
    if (result.replaced) {
      try {
        await this.ports.notify(threadId, describeDropped(dropped));
      } catch {
        this.ports.log({ source: "THREAD", subject: `${threadId} dropped guard notice`, status: "failed", detail: "guards still pruned" });
      }
    }
    return result.settings?.guards ?? next;
  }

  #now() {
    return this.ports.now?.() ?? Date.now();
  }
}
