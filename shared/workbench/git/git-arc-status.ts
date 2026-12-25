/*
 * Exports:
 * - GitArcStatusFullSchema/GitArcStatusFull: selectable expanded status groups, including baseline guards and stack layers.
 * - GitArcClaimLossSchema/GitArcClaimLoss: exact persisted ownership-loss boundary metadata.
 * - GitArcStatusSchema/GitArcStatus: complete status facts shared by inspection and transport, dirt stashes included.
 * - GitArcStatusPresentationSchema/GitArcStatusPresentation/projectGitArcStatus: typed compact facts, preserving count-only groups.
 * - formatGitArcStatus/parseGitArcStatus: round-trip the compact status text used by agents and cards.
 */
import { z } from "workbench-shared/schema";
import { formatGitArcDriftComparison } from "./git-arc-failures";
import { GitArcDirtStashNameSchema } from "./git-arc-storage";

const text = z.string().min(1);
const sha = text.regex(/^[a-f0-9]{7,64}$/iu);
const filePaths = z.array(text);
const summary = z.union([filePaths, z.number().int().nonnegative()]);
export const GitArcStatusFullSchema = z.enum(["dirty", "clean", "unclaimed-dirt", "baseline", "layers"]);
export type GitArcStatusFull = z.infer<typeof GitArcStatusFullSchema>;
export const GitArcClaimLossSchema = z.object({
  version: z.literal(1),
  paths: filePaths.min(1),
  head: sha.nullable(),
  frozen: z.boolean().default(false),
}).strict();
export type GitArcClaimLoss = z.infer<typeof GitArcClaimLossSchema>;
const comparison = z.array(z.object({
  path: text, additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative(),
  binary: z.boolean(), kind: z.enum(["add", "delete", "update"]),
}).strict());
const recovery = z.object({
  kind: z.enum(["lost", "restored"]).default("lost"),
  paths: filePaths,
  headMovement: z.enum(["same", "fast-forward", "incompatible"]),
  commits: z.array(z.object({ commit: sha, subject: z.string(), changedPaths: filePaths }).strict()),
  comparison,
  omittedCommits: z.number().int().nonnegative().default(0),
}).strict();
const proposalSummary = z.object({ proposalId: text, title: z.string() }).strict();
const stackLayers = z.array(z.object({ title: text, pending: z.array(proposalSummary).min(1) }).strict());
const dirtStash = z.object({ name: GitArcDirtStashNameSchema, fileCount: z.number().int().positive(), parked: z.boolean() }).strict();
const DIRT_STASH_PATTERN = /^(\S+) \((\d+) files?\)( parked)?$/u;
export const GitArcStatusSchema = z.object({
  /** Pending proposals outside any sealed stack layer. */
  pending: z.array(proposalSummary),
  /** Own sealed stack layers with pending proposals, bottom first; absent means none. */
  stacked: stackLayers.optional(),
  accepted: z.array(z.object({ proposalId: text, title: z.string(), commitSha: sha }).strict()),
  /** Listed proposals that can no longer be committed, with why; absent means none. */
  unavailable: z.array(z.object({ proposalId: text, title: z.string(), reason: text }).strict()).optional(),
  dirtyClaims: filePaths,
  /** Claims matching both the arc baseline and HEAD: release frees these. */
  cleanClaims: filePaths,
  /** Claims matching the arc baseline but holding unlanded stack-layer content, kept until that layer commits; absent means none. */
  stackedClaims: filePaths.optional(),
  /** Pending sealed-proposal guards, emitted only when explicitly requested. */
  baselineClaims: filePaths.optional(),
  stashedClaims: filePaths,
  /** Named dirt stashes; parked ones (left by settlement) guard nothing. Absent means none. */
  dirtStashes: z.array(dirtStash).optional(),
  unclaimedDirt: filePaths,
  recovery: z.array(recovery),
  unavailableRecovery: filePaths,
}).strict();
export type GitArcStatus = z.infer<typeof GitArcStatusSchema>;
export const GitArcStatusPresentationSchema = GitArcStatusSchema.extend({
  dirtyClaims: summary, cleanClaims: summary, stackedClaims: summary.optional(), baselineClaims: summary.optional(), stashedClaims: summary,
  unclaimedDirt: summary,
  stacked: z.union([stackLayers, z.number().int().nonnegative()]).optional(),
  recovery: z.array(recovery.extend({ paths: summary })),
});
export type GitArcStatusPresentation = z.infer<typeof GitArcStatusPresentationSchema>;

const COMPACT_LIMIT = 5;

export function projectGitArcStatus(input: GitArcStatus, full: readonly GitArcStatusFull[] = []): GitArcStatusPresentation {
  const compact = <Item>(items: Item[], selected = false) => !selected && items.length > COMPACT_LIMIT ? items.length : items;
  const { baselineClaims, ...status } = input;
  return GitArcStatusPresentationSchema.parse({
    ...status,
    ...(input.stacked ? { stacked: compact(input.stacked, full.includes("layers")) } : {}),
    dirtyClaims: compact(input.dirtyClaims, full.includes("dirty")),
    cleanClaims: compact(input.cleanClaims, full.includes("clean")),
    ...(input.stackedClaims?.length ? { stackedClaims: compact(input.stackedClaims, full.includes("clean")) } : {}),
    ...(full.includes("baseline") && baselineClaims ? { baselineClaims: compact(baselineClaims, true) } : {}),
    stashedClaims: compact(input.stashedClaims),
    unclaimedDirt: compact(input.unclaimedDirt, full.includes("unclaimed-dirt")),
    recovery: input.recovery.map((entry) => ({ ...entry, paths: compact(entry.paths) })),
  });
}

/** Said outright, since agents read empty output as unknown ownership. */
const EMPTY_STATUS = "No claims, proposals or unclaimed dirt.";

function quote(value: string) {
  // dxlint-ignore es-no-control-regex -- quote values holding controls
  return !value || /[,"\u0000-\u001f\u007f-\u009f]/u.test(value) || /^\d+$/u.test(value) || value.trim() !== value
    ? JSON.stringify(value) : value;
}
function unquote(value: string): string {
  if (!value.startsWith('"')) return value;
  return text.or(z.literal("")).parse(JSON.parse(value));
}
function splitList(value: string) {
  const result: string[] = [];
  let quoted = false;
  let escaped = false;
  let start = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (escaped) { escaped = false; continue; }
    if (quoted && char === "\\") { escaped = true; continue; }
    if (char === '"') quoted = !quoted;
    if (!quoted && char === ",") {
      if (value[index + 1] !== " ") throw new Error("Invalid status separator.");
      result.push(value.slice(start, index));
      start = index + 2;
      index++;
    }
  }
  if (quoted || escaped) throw new Error("Incomplete status value.");
  result.push(value.slice(start));
  return result;
}
function summarize(paths: string[], full = false) {
  return !full && paths.length > COMPACT_LIMIT ? String(paths.length) : paths.map(quote).join(", ");
}
function parseSummary(value: string) {
  return /^\d+$/u.test(value) ? Number(value) : splitList(value).map(unquote);
}
function readProposal(value: string) {
  const separator = value.indexOf(" ");
  if (separator < 1) throw new Error("Invalid proposal summary.");
  return { proposalId: unquote(value.slice(0, separator)), title: unquote(value.slice(separator + 1)) };
}

export function formatGitArcStatus(input: GitArcStatus, full: readonly GitArcStatusFull[] = []) {
  const status = GitArcStatusSchema.parse(input);
  const lines: string[] = [];
  const layers = status.stacked ?? [];
  if (layers.length > COMPACT_LIMIT && !full.includes("layers")) lines.push(`Stacked layers: ${layers.length}`);
  else for (const layer of layers) {
    lines.push(`Stacked layer: ${JSON.stringify(layer.title)} pending ${layer.pending.map(p => `${quote(p.proposalId)} ${quote(p.title)}`).join(", ")}`);
  }
  if (status.pending.length) lines.push(`Proposals pending: ${status.pending.map(p => `${quote(p.proposalId)} ${quote(p.title)}`).join(", ")}`);
  if (status.accepted.length) lines.push(`Proposals accepted: ${status.accepted.map(p => `${quote(p.proposalId)} ${quote(p.title)} as ${p.commitSha}`).join(", ")}`);
  if (status.unavailable?.length) {
    // Title and reason are always JSON strings so the reason boundary stays unambiguous.
    lines.push(`Proposals unavailable: ${status.unavailable.map(p => `${quote(p.proposalId)} ${JSON.stringify(p.title)} because ${JSON.stringify(p.reason)}`).join(", ")}`);
  }
  for (const [label, paths, selector] of [
    ["Dirty claims", status.dirtyClaims, "dirty"],
    ["Clean claims", status.cleanClaims, "clean"],
    ["Stacked claims", status.stackedClaims ?? [], "clean"],
    ["Unclaimed dirt", status.unclaimedDirt, "unclaimed-dirt"],
  ] as const) if (paths.length) lines.push(`${label}: ${summarize(paths, full.includes(selector))}`);
  if (full.includes("baseline") && status.baselineClaims?.length) {
    lines.push(`Baseline claims: ${summarize(status.baselineClaims, true)}`);
  }
  if (status.stashedClaims.length) {
    lines.push(`Stashed claims: ${summarize(status.stashedClaims)}`);
    lines.push("Arc stashed: only continue working or unstash when you and the user are on the same page about resuming this work.");
  }
  if (status.dirtStashes?.length) {
    lines.push(`Dirt stashes: ${status.dirtStashes.map(({ fileCount, name, parked }) =>
      `${name} (${fileCount} ${fileCount === 1 ? "file" : "files"})${parked ? " parked" : ""}`).join(", ")}`);
  }
  for (const evidence of status.recovery) {
    const restored = evidence.kind === "restored";
    lines.push(`${restored ? "Restored" : "Lost"} claims: ${summarize(evidence.paths)}`);
    if (evidence.headMovement === "incompatible") {
      lines.push(`${restored ? "HEAD before restore" : "HEAD since claim loss"}: incompatible`);
    }
    if (evidence.commits.length) {
      lines.push(`${restored ? "Intersecting commits before restore" : "Intersecting commits"}: ${evidence.commits.map(c => `${c.commit} ${quote(c.subject)}`).join(", ")}`);
    }
    if (evidence.omittedCommits) {
      lines.push(`${restored ? "More intersecting commits before restore" : "More intersecting commits"}: ${evidence.omittedCommits}`);
    }
    if (evidence.comparison.length) {
      lines.push(`${restored ? "Changes after restore" : "Changes since claim loss"}:`);
      lines.push(...formatGitArcDriftComparison(evidence.comparison));
    }
    if (restored) {
      lines.push("Arc restored: checkpoint rebased to current HEAD; inspect the restored diff and resolve any conflict markers before continuing.");
    }
  }
  if (status.unavailableRecovery.length) lines.push(`Claim-loss baseline unavailable: ${status.unavailableRecovery.map(quote).join(", ")}`);
  if (!lines.length && !status.baselineClaims?.length) return EMPTY_STATUS;
  return lines.join("\n");
}

export function parseGitArcStatus(output: string) {
  try {
    const result: GitArcStatusPresentation = {
      pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [],
    };
    let evidence: GitArcStatusPresentation["recovery"][number] | undefined;
    const lines = output.trim() && output.trim() !== EMPTY_STATUS ? output.trim().split(/\r?\n/u) : [];
    const seen = new Set<string>();
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      const separator = line.indexOf(":");
      const label = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? "" : line.slice(separator + 1).trimStart();
      const evidenceLabels = evidence?.kind === "restored"
        ? ["HEAD before restore", "Intersecting commits before restore", "More intersecting commits before restore", "Changes after restore", "Arc restored"]
        : ["HEAD since claim loss", "Intersecting commits", "More intersecting commits", "Changes since claim loss"];
      if (evidence && !evidenceLabels.includes(label)) {
        if (evidence.kind === "restored") throw new Error("Missing restored guidance.");
        result.recovery.push(evidence);
        evidence = undefined;
      }
      if (["Stacked layers", "Proposals pending", "Proposals accepted", "Proposals unavailable", "Dirty claims", "Clean claims", "Stacked claims", "Baseline claims", "Stashed claims", "Dirt stashes", "Unclaimed dirt", "Claim-loss baseline unavailable", "Arc stashed"].includes(label)) {
        if (seen.has(label)) throw new Error("Duplicate status group.");
        seen.add(label);
      }
      switch (label) {
        case "Stacked layer": {
          const match = /^("(?:[^"\\]|\\.)*") pending (.+)$/u.exec(value);
          const layers = result.stacked ?? [];
          if (!match || typeof layers === "number") throw new Error("Invalid stacked layer.");
          result.stacked = [...layers, { title: unquote(match[1]!), pending: splitList(match[2]!).map(readProposal) }];
          break;
        }
        case "Stacked layers":
          if (!/^\d+$/u.test(value) || result.stacked !== undefined) throw new Error("Invalid stacked layer count.");
          result.stacked = Number(value);
          break;
        case "Proposals pending": result.pending = splitList(value).map(readProposal); break;
        case "Proposals accepted":
          result.accepted = splitList(value).map(entry => {
            const at = entry.lastIndexOf(" as ");
            if (at < 0) throw new Error("Invalid acceptance summary.");
            return { ...readProposal(entry.slice(0, at)), commitSha: entry.slice(at + 4) };
          });
          break;
        case "Proposals unavailable":
          result.unavailable = splitList(value).map(entry => {
            const match = /^(\S+) ("(?:[^"\\]|\\.)*") because ("(?:[^"\\]|\\.)*")$/u.exec(entry);
            if (!match) throw new Error("Invalid unavailable summary.");
            return { proposalId: unquote(match[1]!), title: unquote(match[2]!), reason: unquote(match[3]!) };
          });
          break;
        case "Dirty claims": result.dirtyClaims = parseSummary(value); break;
        case "Clean claims": result.cleanClaims = parseSummary(value); break;
        case "Stacked claims": result.stackedClaims = parseSummary(value); break;
        case "Baseline claims": result.baselineClaims = parseSummary(value); break;
        case "Stashed claims": result.stashedClaims = parseSummary(value); break;
        case "Arc stashed":
          if (value !== "only continue working or unstash when you and the user are on the same page about resuming this work.") {
            throw new Error("Invalid stashed guidance.");
          }
          break;
        case "Dirt stashes":
          result.dirtStashes = splitList(value).map(entry => {
            const match = DIRT_STASH_PATTERN.exec(entry);
            if (!match) throw new Error("Invalid dirt stash summary.");
            return { name: match[1]!, fileCount: Number(match[2]), parked: Boolean(match[3]) };
          });
          break;
        case "Unclaimed dirt": result.unclaimedDirt = parseSummary(value); break;
        case "Lost claims":
        case "Restored claims":
          if (evidence) throw new Error("Incomplete recovery group.");
          evidence = {
            paths: parseSummary(value), headMovement: "same", commits: [], comparison: [], omittedCommits: 0,
            kind: label === "Restored claims" ? "restored" : "lost",
          };
          break;
        case "HEAD since claim loss":
        case "HEAD before restore":
          if (!evidence || value !== "incompatible"
            || (label === "HEAD before restore") !== (evidence.kind === "restored")) throw new Error("Invalid head movement.");
          evidence.headMovement = "incompatible";
          break;
        case "Intersecting commits":
        case "Intersecting commits before restore":
          if (!evidence || (label === "Intersecting commits before restore") !== (evidence.kind === "restored")) {
            throw new Error("Missing recovery group.");
          }
          evidence.commits = splitList(value).map(entry => {
            const at = entry.indexOf(" ");
            return { commit: entry.slice(0, at), subject: unquote(entry.slice(at + 1)), changedPaths: [] };
          });
          if (evidence.headMovement !== "incompatible") evidence.headMovement = "fast-forward";
          break;
        case "More intersecting commits":
        case "More intersecting commits before restore":
          if (!evidence || !/^\d+$/u.test(value)
            || (label === "More intersecting commits before restore") !== (evidence.kind === "restored")) {
            throw new Error("Invalid omitted count.");
          }
          evidence.omittedCommits = Number(value);
          break;
        case "Changes since claim loss":
        case "Changes after restore": {
          if (!evidence || (label === "Changes after restore") !== (evidence.kind === "restored")) {
            throw new Error("Missing recovery group.");
          }
          if (value === "none") {
            break;
          }
          if (value) throw new Error("Invalid recovery comparison.");
          const count = /^comparison (\d+)$/u.exec(lines[++index] ?? "");
          if (!count) throw new Error("Missing comparison.");
          for (let row = 0; row < Number(count[1]); row++) {
            const match = /^([ADU])\t\+(\d+)\t-(\d+)\t(.+?)(\tbinary)?$/u.exec(lines[++index] ?? "");
            if (!match) throw new Error("Invalid comparison row.");
            evidence.comparison.push({
              kind: match[1] === "A" ? "add" : match[1] === "D" ? "delete" : "update",
              additions: Number(match[2]), deletions: Number(match[3]), path: unquote(match[4]!), binary: Boolean(match[5]),
            });
          }
          if (lines[++index] !== formatGitArcDriftComparison(evidence.comparison).at(-1)) throw new Error("Invalid comparison totals.");
          break;
        }
        case "Arc restored":
          if (!evidence || evidence.kind !== "restored"
            || value !== "checkpoint rebased to current HEAD; inspect the restored diff and resolve any conflict markers before continuing.") {
            throw new Error("Invalid restored guidance.");
          }
          result.recovery.push(evidence);
          evidence = undefined;
          break;
        case "Claim-loss baseline unavailable": result.unavailableRecovery = splitList(value).map(unquote); break;
        default: throw new Error("Unrecognised status line.");
      }
    }
    if (evidence?.kind === "restored") throw new Error("Missing restored guidance.");
    if (evidence) result.recovery.push(evidence);
    return GitArcStatusPresentationSchema.safeParse(result);
  } catch {
    return GitArcStatusPresentationSchema.safeParse(null);
  }
}
