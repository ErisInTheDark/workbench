/*
 * Exports:
 * - renderGitArcOutput/renderGitArcResponse: render CLI text and typed MCP facts from one Git arc, restack, history or edit
 *   session response.
 */
import type { WorkbenchAgentCliRequest } from "./workbench-agent-cli-commands";
import { formatGitArcEditText, GitArcEditResultSchema } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { escapeGitArcValue, formatGitArcTextReceipt, GitArcStackedProposalSchema, projectGitArcReceipt, projectGitArcStackedProposalReceipt, type GitArcAction, type GitArcReceipt } from "workbench-shared/workbench/git/git-arc-receipts";
import { GIT_ARC_DIFF_TRAILER_PREFIX } from "workbench-shared/workbench/git/git-arc-diff-pages";
import { normalizeDaemonReloadScopes } from "workbench-shared/workbench/daemon-reload";
import { formatGitArcStatus, GitArcStatusFullSchema, GitArcStatusSchema, projectGitArcStatus } from "workbench-shared/workbench/git/git-arc-status";
import { GitCheckpointFileChangeSchema } from "workbench-shared/workbench/git/git-checkpoint-file-change";
import type { GitArcMcpResult } from "workbench-shared/workbench/git/git-arc-mcp-result";
import { formatGitArcRestackText, GitArcRestackResultSchema } from "workbench-shared/workbench/git/git-arc-restack";
import { formatGitArcHistoryText, GitArcHistoryReportSchema } from "workbench-shared/workbench/git/git-arc-history";

type Payload = Record<string, unknown>;
const RETAINED_NOTICE_LIMIT = 10;
const record = (value: unknown): value is Payload => value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: Payload | null | undefined, key: string) => typeof value?.[key] === "string" ? value[key] as string : "";
const paths = (value: Payload | null | undefined, key: string) => Array.isArray(value?.[key]) ? (value[key] as unknown[]).filter((item): item is string => typeof item === "string") : [];
const rows = (value: Payload | null | undefined, key: string) => Array.isArray(value?.[key]) ? (value[key] as unknown[]).filter(record) : [];
const number = (value: Payload | null | undefined, key: string) => typeof value?.[key] === "number" ? value[key] as number : undefined;

export function renderGitArcOutput(request: WorkbenchAgentCliRequest, payload: Payload | null) {
  return renderGitArcResponse(request, payload).text;
}

export function renderGitArcResponse(request: WorkbenchAgentCliRequest, payload: Payload | null): {
  text: string;
  structuredContent: Extract<GitArcMcpResult, { kind: "success" }>;
} {
  if (request.responseKind === "git-arc-status") {
    const status = GitArcStatusSchema.parse(payload);
    const full = paths(request.body, "full").map(value => GitArcStatusFullSchema.parse(value));
    return {
      text: formatGitArcStatus(status, full),
      structuredContent: { kind: "success", version: 1, receipt: null, status: projectGitArcStatus(status, full), changes: [], diff: null, edit: null, restack: null },
    };
  }
  if (request.responseKind === "git-arc-edit") {
    const edit = GitArcEditResultSchema.parse(payload);
    return {
      text: formatGitArcEditText(edit),
      structuredContent: { kind: "success", version: 1, receipt: null, status: {}, changes: [], diff: null, edit, restack: null },
    };
  }
  if (request.responseKind === "git-arc-restack") {
    const restack = GitArcRestackResultSchema.parse(payload);
    return {
      text: formatGitArcRestackText(restack),
      structuredContent: { kind: "success", version: 1, receipt: null, status: {}, changes: [], diff: null, edit: null, restack },
    };
  }
  if (request.responseKind === "git-arc-history") {
    const history = GitArcHistoryReportSchema.parse(payload);
    return {
      text: formatGitArcHistoryText(history),
      structuredContent: { kind: "success", version: 1, receipt: null, status: {}, changes: [], diff: null, edit: null, restack: null, history },
    };
  }
  if (request.responseKind === "git-arc-wait" && string(request.body, "proposalId")) {
    const accepted = GitArcStatusSchema.shape.accepted.parse(payload?.accepted ?? []);
    return {
      text: accepted.length
        ? ["Proposal acceptance complete:", ...accepted.map(proposal =>
          `${escapeGitArcValue(proposal.proposalId)} ${escapeGitArcValue(proposal.title)} as ${proposal.commitSha}`)].join("\n")
        : "No proposals pending acceptance.",
      structuredContent: {
        kind: "success", version: 1, receipt: null, status: { accepted },
        changes: [], diff: null, edit: null, restack: null,
      },
    };
  }
  if (!payload) return {
    text: "No registered Git arc.",
    structuredContent: { kind: "success", version: 1, receipt: null, status: {}, changes: [], diff: null, edit: null, restack: null },
  };
  const action = (request.responseKind === "git-arc-wait" ? "start"
    : request.responseKind === "git-arc-unstash-dirt" && payload.operation === "discard" ? "discard-dirt"
    : request.responseKind.replace("git-arc-", "")) as GitArcAction;
  const dirt = action === "stash-dirt" || action === "unstash-dirt" || action === "discard-dirt";
  const members = rows(payload, "members");
  const sources = members.length ? members : [payload];
  const phase = payload.phase === "workspace" ? "workspace"
    : payload.phase === "resolved" ? "resolved"
    : payload.phase === "stashed" ? "stashed"
    : payload.phase === "plan" || payload.kind === "plan" || action === "plan" ? "plan" : "active";
  const fullScope = action === "stash" || action === "unstash";
  const claimedPaths = action === "stash" ? []
    : action === "release" ? paths(payload, "scopePaths")
    : action === "compare" || action === "diff"
    ? sources.flatMap(member => member.phase === "resolved" || member.phase === "workspace" ? [] : paths(member, "scopePaths"))
    : phase === "plan" ? paths(payload, "claimedPaths") : paths(payload, "scopePaths");
  const plannedPaths = phase === "plan" && action !== "release"
    ? paths(payload, "plannedPaths").length ? paths(payload, "plannedPaths") : paths(payload, "scopePaths")
    : undefined;
  const additions = action === "start" ? paths(payload, "acquiredClaims")
    : Array.isArray(payload.addedClaims) ? paths(payload, "addedClaims") : paths(payload, "additionalClaims");
  const removals = action === "start" ? paths(payload, "releasedClaims")
    : Array.isArray(payload.removedClaims) ? paths(payload, "removedClaims") : paths(payload, "releasedClaims");
  const added = new Set(additions);
  const removed = new Set(removals);
  const planningDrift = sources.flatMap((member) => {
    const drift = record(member.planningDrift) ? member.planningDrift : null;
    const previousRef = string(drift, "previousRef");
    const changed = paths(drift, "paths");
    return previousRef && changed.length ? [{ previousRef, paths: changed }] : [];
  });
  const ref = string(payload, action === "propose" ? "sourceCheckpoint" : "checkpointCommit");
  const lines: string[] = [];
  let receipt: GitArcReceipt | null = null;
  const inspectsProposal = (action === "compare" || action === "diff") && sources.some((member) => Boolean(string(member, "proposalId")));
  if (ref && !inspectsProposal) {
    receipt = {
      action, phase, fullScope, claimedPaths, claimedPathCount: claimedPaths.length, ref, version: 1,
      intentName: string(payload, "intentName") || null,
      ...(fullScope ? { plannedPaths, adoptedPaths: paths(payload, "adoptedPaths") } : {
        ...(plannedPaths ? { plannedPathCount: plannedPaths.length } : {}),
        ...(action === "plan" || action === "claims" ? { adoptedPathCount: paths(payload, "adoptedPaths").length } : {}),
      }),
      ...(payload.unchanged === true ? { unchanged: true } : {}),
      additionalClaims: additions.filter((path) => !removed.has(path)),
      removedClaims: removals.filter((path) => !added.has(path)),
      ...(action === "stash" || action === "adopt" ? { stashedPaths: paths(payload, "stashedPaths") } : {}),
      ...(action === "unstash" || action === "unstash-dirt" ? { conflictedPaths: paths(payload, "conflictedPaths") } : {}),
      ...(dirt ? { dirtStash: string(payload, "name") } : {}),
      ...(action === "stash-dirt" || action === "discard-dirt" ? { stashedPaths: paths(payload, "paths") } : {}),
      ...(action === "unstash-dirt" ? { restoredPaths: paths(payload, "paths") } : {}),
      invalidatedProposals: sources.flatMap((member) => rows(member, "invalidatedProposals").map((invalidated) => ({ proposalId: string(invalidated, "proposalId"), reason: string(invalidated, "reason") }))),
      planningDrift,
      memberRefs: members.flatMap((member) => {
        const memberRef = string(member, action === "propose" ? "sourceCheckpoint" : "checkpointCommit");
        return memberRef ? [{ ref: memberRef, rootId: string(member, "rootId") }] : [];
      }),
      ...(string(payload, "proposalId") ? { proposalId: string(payload, "proposalId") } : {}),
      ...(action === "stack" || action === "unstack" ? {
        layer: string(payload, "layerTitle"),
        // Layers sealed before summaries were recorded only know their proposal ids.
        ...(Array.isArray(payload.layerProposals)
          ? {
            stackedProposals: GitArcStackedProposalSchema.array().parse(payload.layerProposals)
              .map(projectGitArcStackedProposalReceipt),
          }
          : { proposals: paths(payload, "proposalIds").map(proposalId => ({ proposalId, status: "proposed" as const })) }),
      } : {}),
      ...(string(payload, "rootId") ? { rootId: string(payload, "rootId") } : {}),
      reloadScopes: normalizeDaemonReloadScopes(paths(payload, "reloadScopes")),
    };
    receipt = projectGitArcReceipt(receipt);
    lines.push(formatGitArcTextReceipt(receipt));
  }
  const ignored = paths(payload, "skippedIgnoredPaths");
  if (ignored.length) lines.push(`skipped gitignored ${ignored.length}`, ...ignored.map(escapeGitArcValue));
  const retained = paths(payload, "retainedPaths");
  if (retained.length) {
    lines.push(
      payload.kind === "plan" ? "Starting this plan will retain claims to dirty or proposed files:" : "Retained claims to dirty or proposed files:",
      ...retained.slice(0, RETAINED_NOTICE_LIMIT).map(escapeGitArcValue),
      ...(retained.length > RETAINED_NOTICE_LIMIT ? [`+${retained.length - RETAINED_NOTICE_LIMIT} more`] : []),
    );
  }
  for (const drift of planningDrift) {
    lines.push("Baselines refreshed. Inspect before presenting the revised plan.",
      `git_arc_diff ${JSON.stringify({ ref: drift.previousRef, paths: drift.paths })}`);
  }
  if (action === "diff") {
    const diff = string(payload, "diff");
    const binaryDiffPaths = paths(payload, "binaryDiffPaths");
    // Text diff bytes remain exact. Protocol facts precede them; binary omissions and pagination follow the existing trailer.
    lines.push(diff || (binaryDiffPaths.length
      ? "No text differences from this baseline."
      : "No differences from this baseline."), GIT_ARC_DIFF_TRAILER_PREFIX);
    for (const filePath of binaryDiffPaths) lines.push(`Binary diff omitted: ${escapeGitArcValue(filePath)}`);
    const selected = paths(request.body, "paths").length || rows(request.body, "roots").some((root) => paths(root, "paths").length);
    if (!selected) {
      const nextPage = number(payload, "nextPage");
      const target = {
        ...(request.body?.targetThreadId ? { threadId: request.body.targetThreadId } : {}),
        ...(request.body?.ref ? { ref: request.body.ref } : {}),
        ...(request.body?.checkpointCommit ? { ref: request.body.checkpointCommit } : {}),
        ...(request.body?.refs ? { refs: request.body.refs } : {}),
      };
      lines.push(nextPage === undefined ? "end diff" : `next git_arc_diff ${JSON.stringify({ ...target, page: nextPage })}`);
      for (const filePath of paths(payload, "oversizedDiffPaths")) {
        lines.push(`Oversized diff omitted. git_arc_diff ${JSON.stringify({ ...target, paths: [filePath] })}`);
      }
    } else lines.push("end diff");
  }
  if (action === "compare") {
    const changes = rows(payload, "changes");
    if (!changes.length) lines.push("No differences from this baseline.");
    for (const change of changes) {
      const kind = record(change.kind) ? string(change.kind, "type").slice(0, 1).toUpperCase() : "M";
      lines.push(`${kind || "M"}\t+${number(change, "additions") ?? 0}\t-${number(change, "deletions") ?? 0}\t${escapeGitArcValue(string(change, "path"))}`);
    }
  }
  if (action === "diff" || action === "compare") {
    const dirt = paths(payload, "unclaimedDirtPaths");
    lines.push(`unclaimed dirt ${dirt.length}`, ...dirt.map(escapeGitArcValue));
  }
  if (action === "propose") {
    const proposalId = string(payload, "proposalId");
    lines.push(request.body?.action === "proposalRescind" ? `Rescinded proposal ${escapeGitArcValue(proposalId)}`
      : proposalId ? `Proposal ready ${escapeGitArcValue(proposalId)}` : "No uncommitted changes to propose.");
  }
  if (action === "restore") {
    const restored = paths(payload, "restoredPaths");
    lines.push(`restored ${restored.length}`, ...restored.map(escapeGitArcValue));
  }
  if ((action === "unstash" || action === "unstash-dirt") && paths(payload, "conflictedPaths").length) {
    lines.push(
      "Resolve the conflict markers directly. No Git continuation or abort command is required.",
    );
  }
  if (action === "release" && request.body?.action === "arcRelease" && request.body.disown !== true && claimedPaths.length) {
    lines.push(
      "These claims remain, dirty or holding unlanded stack-layer content:",
      ...claimedPaths.slice(0, RETAINED_NOTICE_LIMIT).map(escapeGitArcValue),
      ...(claimedPaths.length > RETAINED_NOTICE_LIMIT ? [`+${claimedPaths.length - RETAINED_NOTICE_LIMIT} more`] : []),
      "Set disown, optionally with paths, to release dirty claims.",
    );
  }
  return {
    text: lines.join("\n"),
    structuredContent: {
      kind: "success", version: 1, receipt, status: {},
      // Compare cards show counts only; transcripts must not retain whole-file diff text.
      changes: action === "compare"
        ? GitCheckpointFileChangeSchema.array().parse(payload.changes ?? []).map(change => ({ ...change, diff: "" }))
        : [],
      diff: action === "diff" ? string(payload, "diff") : null,
      edit: null,
      restack: null,
    },
  };
}
