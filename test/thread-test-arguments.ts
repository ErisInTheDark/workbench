/*
 * Exports:
 * - ThreadTestProvider/ThreadTestMode/ThreadTestSelection: explicit test-only provider modes.
 * - ThreadTestCompaction/ThreadTestArguments: which compaction route the journey's manual compaction takes, with the provider modes.
 * - parseThreadTestArguments: reject absent, duplicate or unsupported selections before trusted execution.
 */
export type ThreadTestProvider = "codex" | "opencode" | "claude" | "antigravity";
export type ThreadTestMode = "paid" | "fake";
export type ThreadTestSelection = Partial<Record<ThreadTestProvider, ThreadTestMode>>;
/** warm: the agent writes its handoff on the current session; cold: a changed prefix makes the cache cold, so the agent recovers. */
export type ThreadTestCompaction = "warm" | "cold";
export interface ThreadTestArguments { providers: ThreadTestSelection; compaction: ThreadTestCompaction }

const USAGE = "--codex=paid|fake --opencode=paid|fake --claude=paid|fake --antigravity=fake [--compaction=warm|cold]";

export function parseThreadTestArguments(args: readonly string[]): ThreadTestArguments {
  const values = args[0] === "--" ? args.slice(1) : args;
  const providers: ThreadTestSelection = {};
  let compaction: ThreadTestCompaction | null = null;
  for (const value of values) {
    const route = /^--compaction=(warm|cold)$/u.exec(value);
    if (route) {
      if (compaction) throw new Error("Duplicate thread test compaction route.");
      compaction = route[1] as ThreadTestCompaction;
      continue;
    }
    // Antigravity runs only against the fake model: a paid run would mean a real Google account.
    const match = /^--(codex|opencode|claude)=(paid|fake)$/u.exec(value) ?? /^--(antigravity)=(fake)$/u.exec(value);
    if (!match) throw new Error(`Unsupported thread test selection: ${value}. Usage: ${USAGE}`);
    const provider = match[1] as ThreadTestProvider;
    if (providers[provider]) throw new Error(`Duplicate thread test provider: ${provider}`);
    providers[provider] = match[2] as ThreadTestMode;
  }
  if (!Object.keys(providers).length) {
    throw new Error(`Select providers explicitly: ${USAGE}.`);
  }
  return { providers, compaction: compaction ?? "warm" };
}
