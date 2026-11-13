/*
 * Exports:
 * - default WorkbenchProposalSizeRepository: record Git arc proposals' changed-file counts as they change, and read how
 *   many proposed files each of a thread's turns added.
 */
import type Database from "better-sqlite3";
import type { WorkbenchGitProposalSizeSnapshot } from "../../stats/git-claim-observation.ts";

export default class WorkbenchProposalSizeRepository {
  constructor(private readonly database: Database.Database) {}

  /** Writes only proposals whose file count differs from their last recorded one. */
  record({ observedAt, proposals, threadId }: WorkbenchGitProposalSizeSnapshot) {
    const latest = this.database.prepare(`
      SELECT files FROM git_proposal_sizes WHERE thread_id = ? AND root_id = ? AND proposal_id = ?
      ORDER BY observed_at DESC LIMIT 1
    `).pluck();
    const insert = this.database.prepare(`
      INSERT INTO git_proposal_sizes (thread_id, root_id, proposal_id, observed_at, files) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET files = excluded.files
    `);
    this.database.transaction(() => {
      for (const { files, proposalId, rootId } of proposals) {
        if (latest.get(threadId, rootId, proposalId) === files) continue;
        insert.run(threadId, rootId, proposalId, observedAt, files);
      }
    })();
  }

  /**
   * For each turn (by thread, ending at `endedAt`, in order), the files its proposals grew by, so an amendment counts only
   * what it added. Null for turns that ended before anything was recorded: their size is unknown, not zero.
   */
  proposedFiles(threads: ReadonlyMap<string, readonly { endedAt: number }[]>) {
    const since = this.database.prepare("SELECT MIN(observed_at) FROM git_proposal_sizes").pluck().get() as number | null;
    const rows = this.database.prepare(`
      SELECT thread_id, root_id, proposal_id, observed_at, files FROM git_proposal_sizes
      WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY thread_id, observed_at
    `).all(JSON.stringify([...threads.keys()])) as Array<{
      files: number; observed_at: number; proposal_id: string; root_id: string; thread_id: string;
    }>;
    const byThread = new Map<string, typeof rows>();
    for (const row of rows) byThread.set(row.thread_id, [...byThread.get(row.thread_id) ?? [], row]);
    return new Map([...threads].map(([threadId, turns]) => {
      const pending = byThread.get(threadId) ?? [];
      const sizes = new Map<string, number>();
      let next = 0;
      return [threadId, turns.map(({ endedAt }): number | null => {
        let grown = 0;
        for (; next < pending.length && pending[next]!.observed_at <= endedAt; next += 1) {
          const { files, proposal_id: proposalId, root_id: rootId } = pending[next]!;
          const key = `${rootId}\0${proposalId}`;
          grown += Math.max(0, files - (sizes.get(key) ?? 0));
          sizes.set(key, Math.max(files, sizes.get(key) ?? 0));
        }
        return since === null || endedAt < since ? null : grown;
      })];
    }));
  }
}
