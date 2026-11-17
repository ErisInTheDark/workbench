/*
 * Exports:
 * - GitClaimPathFile/GitClaimPathFileSchema: strict bulk claim selection stored outside command argv.
 * - readGitClaimPathFile: load one cwd-contained JSON claim selection.
 */
import type { z } from "workbench-shared/schema";
import { GitArcClaimsSchema } from "workbench-shared/workbench/git/checkpoint-contracts";
import { readCwdJsonFile } from "./cwd-json-file";

export const GitClaimPathFileSchema = GitArcClaimsSchema.omit({ inherit: true });
export type GitClaimPathFile = z.infer<typeof GitClaimPathFileSchema>;

export async function readGitClaimPathFile(cwd: string, file: string): Promise<GitClaimPathFile> {
  return await readCwdJsonFile(cwd, file, GitClaimPathFileSchema, "claim paths");
}
