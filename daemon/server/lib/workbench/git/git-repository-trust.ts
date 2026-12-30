/*
 * Exports:
 * - isTrustedGitRepository: whether Git will work in a repository root for the daemon's user, false only when Git refuses
 *   it as owned by someone else (such as a folder a sandboxed shell made); roots Git answered in are remembered per process.
 */
import { GitProcessError, gitProcesses } from "./GitProcessHost";

const FOREIGN_OWNER = /dubious ownership/u;
// Only roots Git answered in are kept: a refused folder may be fixed (re-owned, allowlisted) while the daemon runs.
const trusted = new Set<string>();

/**
 * Asks Git rather than assuming trust: a folder another user owns can name its own Git dir and config, which must never
 * run as the daemon's user. Failures other than Git's ownership refusal count as trusted, leaving them to their callers.
 */
export async function isTrustedGitRepository(root: string) {
  if (trusted.has(root)) return true;
  try {
    await gitProcesses.runText({ args: ["rev-parse", "--git-dir"], cwd: root });
  } catch (error) {
    return !(error instanceof GitProcessError && FOREIGN_OWNER.test(error.stderr));
  }
  trusted.add(root);
  return true;
}
