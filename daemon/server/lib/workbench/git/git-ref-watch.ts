/*
 * Exports:
 * - default watchGitRefs: watch a checkout's HEAD, index, config, packed-refs, its stash ref and selected loose ref trees
 *   for changes.
 * - GitRefWatchDirectories: the per-worktree and common Git directories one watch spans.
 */
import fs from "node:fs/promises";
import path from "node:path";

import watchOffLoop from "../../off-loop-watch";

export interface GitRefWatchDirectories {
  gitDir: string;
  commonDir: string;
}

const ROOT_FILES = new Set(["HEAD", "index", "config", "packed-refs"]);
const REF_FILES = new Set(["stash"]);

/** Watches only small ref trees, never object storage or the checkout, off the event loop. Returns the stop function. */
export default async function watchGitRefs(
  { gitDir, commonDir }: GitRefWatchDirectories,
  refTrees: readonly ("heads" | "remotes")[],
  changed: () => void,
  warn: (error: Error) => void,
) {
  const stops: Array<() => void> = [];
  const watching: Promise<void>[] = [];
  const attach = (directory: string, files: ReadonlySet<string> | null) => {
    const watch = watchOffLoop(directory, { recursive: !files }, filename => {
      if (!files || !filename || files.has(filename)) changed();
    }, warn);
    stops.push(watch.close);
    watching.push(watch.ready);
  };
  try {
    for (const directory of new Set([gitDir, commonDir])) attach(directory, ROOT_FILES);
    const refs = path.join(commonDir, "refs");
    await fs.mkdir(refs, { recursive: true });
    attach(refs, REF_FILES);
    for (const tree of refTrees) {
      const directory = path.join(refs, tree);
      // Git tolerates empty ref directories; creating one lets the watch start before the first ref lands.
      await fs.mkdir(directory, { recursive: true });
      attach(directory, null);
    }
    // Changes from here on are seen, as with a watch started on this thread.
    await Promise.all(watching);
  } catch (error) {
    for (const stop of stops) stop();
    throw error;
  }
  return () => { for (const stop of stops) stop(); };
}
