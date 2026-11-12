/*
 * Exports:
 * - WorkbenchToolRevealsPorts: what the thread's current context was shown, recording more, and rendering tool specs.
 * - default WorkbenchToolReveals: own revealing deferred Workbench tools in full when an event means the agent needs them next, once
 *   per agent context; a fresh session forgets every reveal, so the next event reveals again.
 */

export interface WorkbenchToolRevealsPorts {
  readRevealed(threadId: string): Promise<readonly string[]>;
  noteRevealed(threadId: string, toolIds: readonly string[]): Promise<void>;
  /** Full specs for these tool ids, skipping ids no command answers to; empty when none. */
  describe(toolIds: readonly string[]): string;
}

export default class WorkbenchToolReveals {
  constructor(private readonly ports: WorkbenchToolRevealsPorts) {}

  /** Specs of the tools this context has not yet been shown, recorded as shown; empty when it has seen them all. */
  async reveal(threadId: string, toolIds: readonly string[]) {
    const revealed = await this.ports.readRevealed(threadId);
    const fresh = [...new Set(toolIds)].filter(id => !revealed.includes(id));
    const text = fresh.length ? this.ports.describe(fresh) : "";
    if (!text) return "";
    await this.ports.noteRevealed(threadId, [...revealed, ...fresh]);
    return `Tools you need next, in full:\n\n${text}`;
  }
}
