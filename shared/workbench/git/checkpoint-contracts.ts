/*
 * Exports:
 * - GitArcClaimRootSchema: root-qualified literal claim edits.
 * - GitArcClaimsSchema: inherited active scope edits.
 * - GitArcAdoptionSourceSchema: exclusive admitted-thread or owned-child source.
 * - GitArcPlanClaimsSchema: replacement or inherited planning scope.
 * - GitArcRootPathsSchema/GitArcRootPaths and GitArcPlanRootSchema/GitArcPlanRoot: root-qualified path selections.
 * - GitArcMemberRefSchema/GitArcMemberRef and GitArcInspectionMemberRefSchema/GitArcInspectionMemberRef: lifecycle and inspection refs.
 * - GitCheckpointRequestSchema/GitCheckpointRequest: stateless checkpoint and edit session requests.
 * - GitArcViewIncludeSchema/GitArcViewInclude: how much of the viewing thread's own work a build view includes.
 * - GitArcBaseViewRequestSchema/GitArcBaseViewRequest: thread-less base or ref view reads and the per-thread view listing.
 * - GitCheckpointFileChangeSchema/GitCheckpointFileChange: per-file inspection changes.
 * - GitCheckpointCompareResultSchema/GitCheckpointCompareResult: local and workspace inspection results.
 * - GitArcStashResultSchema/GitArcStashResult: browser-safe stash and unstash lifecycle result.
 * - GitArcDirtStashResultSchema/GitArcDirtStashResult: one named dirt stash's stash, unstash or discard receipt.
 * - GitArcStackResultSchema/GitArcStackResult: sealed or reopened stack layer receipt.
 * - GitArcRestackEditsSchema/GitArcRestackEdits: drops, path strips and folds one restack applies together, optionally partially or as a dry run.
 * - GitArcClaimViewSchema/GitArcClaimView/GitArcClaimViewResultSchema/GitArcClaimViewResult: per-repository build view tree, held owners and mirror counts.
 * - GitArcHeldPathsSchema/GitArcHeldPaths/GitArcHeldPathsResultSchema/GitArcHeldPathsResult: per-repository held owners, the baseline tree holding their view bytes, those bytes on request, and the write stamps that change when those claims may.
 * - GitArcViewSchema/GitArcView/GitArcViewsResultSchema/GitArcViewsResult: claim holders and every unsettled thread, each a selectable view, with its parent.
 * - GitArcClaimCheckPathSchema/GitArcClaimCheckPath/GitArcClaimCheckResultSchema/GitArcClaimCheckResult: per-path claim state for tools writing from an agent shell, plus any denial.
 * - GitCheckpointProposalSchema/GitCheckpointProposal: durable proposal presentation, with the submodule pin its acceptance bumps.
 * - GitArcProposalCommitEntry: one proposal's commit choices inside a batched acceptance.
 * - GitArcProposalCommitManyResultSchema/GitArcProposalCommitManyResult: landed proposals and the first failure of a batch.
 */
import { z } from "workbench-shared/schema";
import { GitArcEditOperationsSchema } from "./git-arc-edit-contracts";
import { GitArcFailureSchema } from "./git-arc-failures";
import { GitArcHistoryPlanSchema, GitArcHistoryStrategySchema } from "./git-arc-history";
import { GitArcStackedProposalSchema } from "./git-arc-receipts";
import { gitArcRejectionIssue } from "./git-arc-rejections";
import { GitArcDirtStashNameSchema } from "./git-arc-storage";
import { GitArcStatusFullSchema } from "./git-arc-status";
import { GitCheckpointFileChangeSchema } from "./git-checkpoint-file-change.ts";

export { GitCheckpointFileChangeSchema, type GitCheckpointFileChange } from "./git-checkpoint-file-change.ts";

const nonEmptyString = z.string().trim().min(1);
const checkpointSha = nonEmptyString.regex(/^[a-f0-9]{7,64}$/iu);
const checkpointPaths = z.array(nonEmptyString).min(1);
const optionalCheckpointPaths = z.array(nonEmptyString);
const rootId = nonEmptyString;

export const GitArcRestackEditsSchema = z.object({
  drop: z.array(nonEmptyString).default([]),
  dryRun: z.boolean().default(false),
  fold: z.array(z.object({ into: nonEmptyString, proposalId: nonEmptyString }).strict()).default([]),
  partial: z.boolean().default(false),
  strip: z.array(z.object({ paths: checkpointPaths, proposalId: nonEmptyString }).strict()).default([]),
}).strict();
export type GitArcRestackEdits = z.infer<typeof GitArcRestackEditsSchema>;

export const GitArcAdoptionSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), threadId: nonEmptyString }).strict(),
  z.object({ kind: z.literal("subagent"), name: nonEmptyString }).strict(),
]);

const claimPaths = {
  addPaths: optionalCheckpointPaths.default([]),
  removePaths: optionalCheckpointPaths.default([]),
  adoptPaths: optionalCheckpointPaths.default([]),
};
export const GitArcClaimRootSchema = z.object({ ...claimPaths, rootId }).strict();
const claimChanges = {
  ...claimPaths,
  roots: z.array(GitArcClaimRootSchema).default([]),
};
export const GitArcClaimsSchema = z.object({ ...claimChanges, inherit: z.literal(true) }).strict();
export const GitArcPlanClaimsSchema = z.object({
  ...claimChanges,
  inherit: z.boolean().default(false),
  intentName: nonEmptyString.optional(),
  intentDescription: z.string().optional(),
}).strict().superRefine((input, context) => {
  if (!input.inherit && !input.intentName) {
    context.addIssue(gitArcRejectionIssue({ reason: "missingPlanName" }, "An initial or replacement plan requires intentName.", ["intentName"]));
  }
  if (!input.inherit && (input.removePaths.length || input.roots.some((root) => root.removePaths.length))) {
    context.addIssue(gitArcRejectionIssue({ reason: "inheritanceRequired" }, "Removing planned entries requires inheritance.", ["inherit"]));
  }
});

export const GitArcRootPathsSchema = z.object({
  paths: optionalCheckpointPaths.default([]),
  rootId,
}).strict();

export const GitArcPlanRootSchema = GitArcRootPathsSchema.extend({
  adoptPaths: optionalCheckpointPaths.default([]),
}).strict();

export const GitArcMemberRefSchema = z.object({
  ref: checkpointSha,
  rootId,
}).strict();

export const GitArcInspectionMemberRefSchema = z.object({
  ref: nonEmptyString,
  rootId,
}).strict();

export type GitArcRootPaths = z.infer<typeof GitArcRootPathsSchema>;
export type GitArcPlanRoot = z.infer<typeof GitArcPlanRootSchema>;
export type GitArcMemberRef = z.infer<typeof GitArcMemberRefSchema>;
export type GitArcInspectionMemberRef = z.infer<typeof GitArcInspectionMemberRefSchema>;

const checkpointBaseRequest = {
  cwd: nonEmptyString,
  threadId: nonEmptyString,
};

/**
 * How much of the viewing thread's own work its view includes: `live` reads its files from disk, `proposed` holds its
 * claims at its sealed layers plus its unsealed pending proposals as they left them, `sealed` at its sealed layers alone.
 */
export const GitArcViewIncludeSchema = z.enum(["live", "proposed", "sealed"]);
export type GitArcViewInclude = z.infer<typeof GitArcViewIncludeSchema>;

const arcTreeRequest = z.object({
  action: z.literal("arcTree"),
  include: GitArcViewIncludeSchema.default("live"),
  /** Absolute gitignored directory inside the repository to mirror the view into. */
  into: nonEmptyString.optional(),
  /** Repository paths the mirrored directory holds; every path when empty. */
  paths: optionalCheckpointPaths.default([]),
});

const arcTreeFilesRequest = z.object({
  action: z.literal("arcTreeFiles"),
  /** Repository holding `tree`: the project's own, or one nested inside it. */
  repoRoot: nonEmptyString,
  /** An immutable tree, such as a held-paths read's baseline; answered as an arc-held frame of `paths`' bytes in it. */
  tree: checkpointSha,
  paths: z.array(nonEmptyString).min(1).max(10_000),
});

const arcHeldRequest = z.object({
  action: z.literal("arcHeld"),
  /** Include each held path's bytes in the view, so callers never read Git themselves. */
  contents: z.boolean().default(false),
  /**
   * The caller's disk bytes per held path (sha256 hex, null where absent), by repository root then repository-relative
   * path. Answers with an arc-held frame carrying only paths whose view bytes differ, or that the caller did not digest.
   */
  diskDigests: z.record(nonEmptyString, z.record(nonEmptyString, z.string().regex(/^[0-9a-f]{64}$/u).nullable())).optional(),
  include: GitArcViewIncludeSchema.default("live"),
});

/**
 * Reads naming no thread, for processes outside agent threads: the base view (every live owner's claims held at HEAD,
 * or with a non-live `include` at what it shows in each owner's own view) and the list of threads whose own views
 * differ from it. A view as one thread is a caller request naming it.
 */
export const GitArcBaseViewRequestSchema = z.discriminatedUnion("action", [
  arcTreeRequest.extend({ cwd: nonEmptyString }).strict(),
  arcTreeFilesRequest.extend({ cwd: nonEmptyString }).strict(),
  arcHeldRequest.extend({
    cwd: nonEmptyString,
    /** Hold every path where the worktree differs from this commit-ish, at that commit, instead of the base view. */
    ref: nonEmptyString.optional(),
  }).strict(),
  z.object({ action: z.literal("arcViews"), cwd: nonEmptyString }).strict(),
]);
export type GitArcBaseViewRequest = z.infer<typeof GitArcBaseViewRequestSchema>;

const proposalCommitEntry = z.object({
  description: z.string(),
  includeNewer: z.boolean(),
  unclaimedSelection: z.object({
    paths: checkpointPaths,
    tree: checkpointSha,
  }).strict().optional(),
  mode: z.enum(["amend", "commit"]).optional(),
  proposalId: nonEmptyString,
  title: nonEmptyString,
});

export type GitArcProposalCommitEntry = z.infer<typeof proposalCommitEntry>;

export const GitCheckpointRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("arcAdoptSource"),
    source: GitArcAdoptionSourceSchema,
    /** Move only these live source claims. */
    paths: checkpointPaths.optional(),
    /** Required when the source has saved stash unless it is discarded: true moves it; false leaves it. */
    transferStash: z.boolean().optional(),
    /** Delete the source's saved stash in the same transition instead of moving or leaving it. */
    discardStash: z.literal(true).optional(),
    /** Hand the selected claims to this owned subagent instead of the caller. */
    releaseToSubagent: z.object({ kind: z.literal("subagent"), name: nonEmptyString }).strict().optional(),
    ...checkpointBaseRequest,
  }).strict()
    .refine(input => !input.releaseToSubagent || input.paths, "Releasing adopted claims to a subagent requires selected paths.")
    .refine(input => !input.discardStash || input.transferStash === undefined, "Choose either discardStash or transferStash."),
  z.object({
    action: z.literal("arcTransferClaims"),
    destination: z.object({ kind: z.literal("subagent"), name: nonEmptyString }).strict(),
    paths: optionalCheckpointPaths.default([]),
    /** Select the source's claims covered by the recipient's inactive plan after applying these edits to that plan. */
    fromPlan: z.object({
      addPaths: optionalCheckpointPaths.default([]),
      removePaths: optionalCheckpointPaths.default([]),
    }).strict().optional(),
    /** Required when the source has saved stash: true moves it; false leaves it. */
    transferStash: z.boolean().optional(),
    /** Required when the selection holds the source's changed files: true moves them; false keeps them and moves the rest. */
    transferDirty: z.boolean().optional(),
    ...checkpointBaseRequest,
  }).strict()
    .refine(input => input.paths.length > 0 || input.fromPlan || input.transferStash === true,
      "A subagent transfer requires live claim paths, fromPlan or transferStash: true.")
    .refine(input => !input.fromPlan || !input.paths.length, "Choose either paths or fromPlan."),
  GitArcPlanClaimsSchema.safeExtend({ action: z.literal("planClaims"), start: z.boolean().default(false), ...checkpointBaseRequest }),
  GitArcClaimsSchema.extend({ action: z.literal("arcClaims"), ...checkpointBaseRequest }),
  z.object({ action: z.literal("arcScope"), ...checkpointBaseRequest }).strict(),
  z.object({
    action: z.literal("arcStatus"),
    full: z.array(GitArcStatusFullSchema).default([]),
    targetThreadId: nonEmptyString.optional(),
    ...checkpointBaseRequest,
  }).strict(),
  z.object({
    action: z.literal("plan"),
    adoptPaths: optionalCheckpointPaths.default([]),
    intentDescription: z.string().default(""),
    intentName: nonEmptyString,
    paths: optionalCheckpointPaths,
    roots: z.array(GitArcPlanRootSchema).default([]),
    ...checkpointBaseRequest,
  }).strict(),
  z.object({ action: z.literal("planAdd"), paths: optionalCheckpointPaths, roots: z.array(GitArcRootPathsSchema).default([]), ...checkpointBaseRequest }),
  z.object({ action: z.literal("planAdopt"), paths: optionalCheckpointPaths, roots: z.array(GitArcRootPathsSchema).default([]), ...checkpointBaseRequest }),
  z.object({ action: z.literal("planRemove"), paths: optionalCheckpointPaths, roots: z.array(GitArcRootPathsSchema).default([]), ...checkpointBaseRequest }),
  z.object({
    action: z.literal("planStart"),
    adoptPaths: optionalCheckpointPaths.default([]),
    intentDescription: z.string().default(""),
    intentName: nonEmptyString,
    paths: optionalCheckpointPaths,
    roots: z.array(GitArcPlanRootSchema).default([]),
    ...checkpointBaseRequest,
  }).strict(),
  z.object({
    action: z.literal("arcContinue"),
    checkpointCommit: checkpointSha.optional(),
    refs: z.array(GitArcMemberRefSchema).default([]),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("arcStart"),
    checkpointCommit: checkpointSha.optional(),
    refs: z.array(GitArcMemberRefSchema).default([]),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("arcWait"),
    checkpointCommit: checkpointSha.optional(),
    proposalId: nonEmptyString.optional(),
    refs: z.array(GitArcMemberRefSchema).default([]),
    ...checkpointBaseRequest,
  }).strict().superRefine((input, context) => {
    if (input.proposalId && (input.checkpointCommit || input.refs.length)) {
      context.addIssue(gitArcRejectionIssue(
        { reason: "invalidArguments", fields: ["proposalId", "checkpointCommit", "refs"] },
        "proposalId cannot be combined with plan refs.",
      ));
    }
  }),
  z.object({
    action: z.literal("arcAdd"),
    paths: optionalCheckpointPaths,
    roots: z.array(GitArcRootPathsSchema).default([]),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("arcAdopt"),
    paths: optionalCheckpointPaths,
    roots: z.array(GitArcRootPathsSchema).default([]),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("arcRemove"),
    paths: optionalCheckpointPaths,
    roots: z.array(GitArcRootPathsSchema).default([]),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("arcRelease"),
    disown: z.boolean().default(false),
    paths: optionalCheckpointPaths.optional(),
    ...checkpointBaseRequest,
  }),
  z.object({ action: z.literal("arcStash"), ...checkpointBaseRequest }).strict(),
  z.object({ action: z.literal("arcUnstash"), ...checkpointBaseRequest }).strict(),
  z.object({ action: z.literal("arcDiscardStash"), ...checkpointBaseRequest }).strict(),
  z.object({ action: z.literal("arcStashDirt"), name: GitArcDirtStashNameSchema, paths: checkpointPaths, ...checkpointBaseRequest }).strict(),
  z.object({
    action: z.literal("arcUnstashDirt"), discard: z.boolean().default(false), name: GitArcDirtStashNameSchema, ...checkpointBaseRequest,
  }).strict(),
  z.object({ action: z.literal("arcStack"), title: nonEmptyString, ...checkpointBaseRequest }).strict(),
  z.object({ action: z.literal("arcUnstack"), ...checkpointBaseRequest }).strict(),
  z.object({
    action: z.literal("arcRestack"),
    ...GitArcRestackEditsSchema.shape,
    ...checkpointBaseRequest,
  }).strict(),
  z.object({
    action: z.literal("arcHistory"),
    operation: z.enum(["start", "view", "resolve", "rewind", "replan", "diff", "apply", "undo", "end"]),
    /** start (optional: the current shape when absent) and replan (required). */
    plan: GitArcHistoryPlanSchema.optional(),
    /** start without a plan: the lowest proposal to rewrite from. */
    from: nonEmptyString.optional(),
    /** resolve: settle these paused files by strategy instead of their scratch files. */
    strategies: z.array(z.object({ path: nonEmptyString, strategy: GitArcHistoryStrategySchema }).strict()).default([]),
    /** resolve: drop remembered resolutions of these files. */
    forget: optionalCheckpointPaths.default([]),
    /** rewind: the step to pause before again (1-based). */
    step: z.number().int().positive().optional(),
    /** diff: a rebuilt proposal's number or title. */
    proposal: nonEmptyString.optional(),
    rootId: rootId.optional(),
    ...checkpointBaseRequest,
  }).strict().superRefine((input, context) => {
    const need = (field: string, present: boolean) => {
      if (!present) context.addIssue(gitArcRejectionIssue({ reason: "invalidArguments", fields: [field] }, `${input.operation} requires ${field}.`, [field]));
    };
    if (input.operation === "replan") need("plan", Boolean(input.plan));
    if (input.operation === "rewind") need("step", input.step !== undefined);
    if (input.operation === "diff") need("proposal", Boolean(input.proposal));
  }),
  z.object({
    action: z.literal("arcEditStart"),
    operations: GitArcEditOperationsSchema,
    rootId: rootId.optional(),
    ...checkpointBaseRequest,
  }).strict(),
  z.object({
    action: z.literal("arcEditView"),
    /** `path` or `path:line` targets whose patch, or hunks covering the line, are returned. */
    diffs: optionalCheckpointPaths.default([]),
    page: z.number().int().positive().default(1),
    rootId: rootId.optional(),
    ...checkpointBaseRequest,
  }).strict(),
  z.object({ action: z.literal("arcEditApply"), rootId: rootId.optional(), ...checkpointBaseRequest }).strict(),
  z.object({ action: z.literal("arcEditRevert"), rootId: rootId.optional(), ...checkpointBaseRequest }).strict(),
  z.object({ action: z.literal("arcEditEnd"), rootId: rootId.optional(), ...checkpointBaseRequest }).strict(),
  z.object({
    action: z.literal("compare"),
    paths: checkpointPaths.optional(),
    ref: nonEmptyString.optional(),
    refs: z.array(GitArcInspectionMemberRefSchema).default([]),
    roots: z.array(GitArcRootPathsSchema).default([]),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("diff"),
    page: z.number().int().positive().optional(),
    paths: checkpointPaths.optional(),
    ref: nonEmptyString.optional(),
    refs: z.array(GitArcInspectionMemberRefSchema).default([]),
    roots: z.array(GitArcRootPathsSchema).default([]),
    targetThreadId: nonEmptyString.optional(),
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("proposalCreate"),
    amend: z.boolean().default(false),
    amendProposalId: nonEmptyString.optional(),
    description: z.string(),
    freshDescription: z.string().optional(),
    freshTitle: nonEmptyString.optional(),
    paths: checkpointPaths.optional(),
    rootId: rootId.optional(),
    title: z.string(),
    ...checkpointBaseRequest,
  }).strict().superRefine((input, context) => {
    if (input.amend && !input.amendProposalId) {
      context.addIssue(gitArcRejectionIssue({ reason: "missingAmendTarget" }, "amend requires amendProposalId.", ["amendProposalId"]));
    }
    if (!input.amend && (input.freshTitle !== undefined || input.freshDescription !== undefined)) {
      context.addIssue(gitArcRejectionIssue({ reason: "unexpectedFreshMetadata" }, "Fresh commit metadata requires amend.", ["freshTitle"]));
    }
  }),
  z.object({
    action: z.literal("proposalRescind"),
    proposalId: nonEmptyString,
    ...checkpointBaseRequest,
  }),
  z.object({
    action: z.literal("proposalState"),
    includeNewer: z.boolean(),
    includeUnclaimed: z.boolean().optional(),
    proposalId: nonEmptyString,
    ...checkpointBaseRequest,
  }),
  z.object({ action: z.literal("proposalCommit"), ...proposalCommitEntry.shape, ...checkpointBaseRequest }),
  z.object({
    action: z.literal("proposalCommitMany"),
    /** Committed in order, stopping at the first that fails; earlier ones stay landed. */
    entries: z.array(proposalCommitEntry).min(1).max(200),
    ...checkpointBaseRequest,
  }).strict(),
  z.object({
    action: z.literal("readDiffArtifact"),
    diffArtifactId: nonEmptyString.regex(/^[a-f0-9]{64}$/u),
    ...checkpointBaseRequest,
  }),
  arcTreeRequest.extend(checkpointBaseRequest).strict(),
  arcTreeFilesRequest.extend(checkpointBaseRequest).strict(),
  arcHeldRequest.extend(checkpointBaseRequest).strict(),
  z.object({
    action: z.literal("arcCheck"),
    /** Files the caller wants to write, existing or not: absolute, root-relative or root-qualified like other arc paths. */
    paths: checkpointPaths,
    ...checkpointBaseRequest,
  }).strict(),
  z.object({
    action: z.literal("restore"),
    checkpointCommit: nonEmptyString.optional(),
    confirmRestore: z.boolean().optional(),
    paths: z.array(nonEmptyString).optional(),
    refs: z.array(GitArcInspectionMemberRefSchema).default([]),
    roots: z.array(GitArcRootPathsSchema).default([]),
    ...checkpointBaseRequest,
  }),
]).superRefine((input, context) => {
  if (
    (input.action === "planAdd" || input.action === "planAdopt" || input.action === "planRemove"
      || input.action === "arcAdd" || input.action === "arcAdopt" || input.action === "arcRemove")
    && !input.paths.length
    && !input.roots.length
  ) {
    context.addIssue(gitArcRejectionIssue({ reason: "missingSelectedPaths" }, "At least one path or root scope is required."));
  }
  if (
    input.action === "diff"
    && input.page !== undefined && input.page !== 1
    && (Boolean(input.paths?.length) || input.roots.some(({ paths }) => paths.length > 0))
  ) {
    context.addIssue(gitArcRejectionIssue({ reason: "selectedPathPaging" }, "Selected paths return one complete diff. Only page 1 is valid."));
  }
});

export type GitCheckpointRequest = z.infer<typeof GitCheckpointRequestSchema>;

const GitCheckpointCompareMemberSchema = z.object({
  phase: z.enum(["plan", "active", "stashed", "resolved"]).optional(),
  changes: z.array(GitCheckpointFileChangeSchema),
  checkpointCommit: checkpointSha,
  checkpointRef: nonEmptyString,
  intentName: z.string().nullable(),
  proposalId: nonEmptyString.optional(),
  repoRoot: nonEmptyString,
  rootId,
  scopePaths: optionalCheckpointPaths,
});

export const GitCheckpointCompareResultSchema = z.object({
  phase: z.enum(["plan", "active", "stashed", "resolved", "workspace"]).optional(),
  changes: z.array(GitCheckpointFileChangeSchema),
  checkpointCommit: checkpointSha,
  checkpointRef: nonEmptyString,
  hasUncommittedChanges: z.boolean().optional(),
  intentName: z.string().nullable(),
  members: z.array(GitCheckpointCompareMemberSchema).optional(),
  proposalId: nonEmptyString.optional(),
  repoRoot: nonEmptyString,
  scopePaths: optionalCheckpointPaths,
});
export type GitCheckpointCompareResult = z.infer<typeof GitCheckpointCompareResultSchema>;

export const GitArcStashResultSchema = z.object({
  conflictedPaths: z.array(nonEmptyString),
  phase: z.enum(["active", "stashed"]),
  stashedPaths: z.array(nonEmptyString),
}).strict();
export type GitArcStashResult = z.infer<typeof GitArcStashResultSchema>;

/**
 * `paths` are the files the stash saved, restored, or (discarded) dropped; text conflicts are editable markers in place.
 * `scopePaths` are the thread's live claims afterwards, dirt guards included.
 */
export const GitArcDirtStashResultSchema = z.object({
  checkpointCommit: checkpointSha,
  conflictedPaths: z.array(nonEmptyString),
  intentName: z.string().nullable(),
  name: GitArcDirtStashNameSchema,
  operation: z.enum(["stash", "unstash", "discard"]),
  paths: z.array(nonEmptyString),
  scopePaths: z.array(nonEmptyString),
}).strict();
export type GitArcDirtStashResult = z.infer<typeof GitArcDirtStashResultSchema>;

export const GitArcStackResultSchema = z.object({
  checkpointCommit: checkpointSha,
  intentName: z.string().nullable(),
  layerId: nonEmptyString,
  layerProposals: z.array(GitArcStackedProposalSchema).optional(),
  layerTitle: nonEmptyString,
  phase: z.enum(["active", "stashed", "resolved"]),
  proposalIds: z.array(nonEmptyString),
  repoRoot: nonEmptyString,
  scopePaths: optionalCheckpointPaths,
  stackTip: checkpointSha.nullable(),
}).strict();
export type GitArcStackResult = z.infer<typeof GitArcStackResultSchema>;

export const GitArcClaimViewSchema = z.object({
  /** Mirrored files rewritten or removed; present only when the view was mirrored into a directory. */
  deleted: z.number().int().nonnegative().optional(),
  head: checkpointSha.nullable(),
  held: z.array(z.object({ paths: z.array(nonEmptyString), threadId: nonEmptyString }).strict()),
  repoRoot: nonEmptyString,
  tree: checkpointSha,
  written: z.number().int().nonnegative().optional(),
}).strict();
export type GitArcClaimView = z.infer<typeof GitArcClaimViewSchema>;
export const GitArcClaimViewResultSchema = z.object({ repositories: z.array(GitArcClaimViewSchema) }).strict();
export type GitArcClaimViewResult = z.infer<typeof GitArcClaimViewResultSchema>;

export const GitArcHeldPathsSchema = GitArcClaimViewSchema.pick({ head: true, repoRoot: true }).extend({
  /** Paths each owner holds; a ref view's single owner is null, since the ref, not a thread, holds them. */
  held: z.array(z.object({ paths: z.array(nonEmptyString), threadId: nonEmptyString.nullable() }).strict()),
  /** Tree whose bytes at each held path match the caller's arc tree there. */
  baseline: checkpointSha,
  /** Requested only: each held path's checkout bytes in the view (base64), null where the view lacks it. */
  contents: z.record(z.string().min(1), z.string().nullable()).optional(),
}).strict();
export type GitArcHeldPaths = z.infer<typeof GitArcHeldPathsSchema>;
export const GitArcHeldPathsResultSchema = z.object({
  repositories: z.array(GitArcHeldPathsSchema),
  /** Files that change whenever a write lease gating these claims is granted, so readers can notice later claims. */
  writeStamps: z.array(nonEmptyString).optional(),
}).strict();
export type GitArcHeldPathsResult = z.infer<typeof GitArcHeldPathsResultSchema>;

export const GitArcViewSchema = z.object({
  /** Files this thread's live claims hold back from every other view; 0 for an unsettled thread between arcs. */
  heldPaths: z.number().int().nonnegative(),
  intent: z.string().nullable(),
  /** The parent of a subagent thread, so pickers can nest it; null for top-level threads. */
  parentThreadId: nonEmptyString.nullable(),
  threadId: nonEmptyString,
  title: z.string().nullable(),
}).strict();
export type GitArcView =z.infer<typeof GitArcViewSchema>;
export const GitArcViewsResultSchema = z.object({ views: z.array(GitArcViewSchema) }).strict();
export type GitArcViewsResult = z.infer<typeof GitArcViewsResultSchema>;

export const GitArcClaimCheckPathSchema = z.discriminatedUnion("state", [
  z.object({ path: nonEmptyString, state: z.enum(["claimed", "unclaimed", "dirty", "ignored"]) }).strict(),
  z.object({ owner: nonEmptyString, path: nonEmptyString, state: z.literal("held"), threadId: nonEmptyString }).strict(),
  /** Writable now, but another thread's inactive plan covers it, so its work would collide later. */
  z.object({ owner: nonEmptyString, path: nonEmptyString, state: z.literal("planned"), threadId: nonEmptyString }).strict(),
  z.object({ path: nonEmptyString, proposalId: nonEmptyString, state: z.literal("frozen") }).strict(),
  z.object({ path: nonEmptyString, sliceId: nonEmptyString, state: z.literal("sliced") }).strict(),
]);
export type GitArcClaimCheckPath = z.infer<typeof GitArcClaimCheckPathSchema>;
export const GitArcClaimCheckResultSchema = z.object({
  /** Why no checked Git-visible path may be written or claimed now: the workflow mode, or no active arc. */
  denial: nonEmptyString.nullable(),
  paths: z.array(GitArcClaimCheckPathSchema),
}).strict();
export type GitArcClaimCheckResult = z.infer<typeof GitArcClaimCheckResultSchema>;

const GitCheckpointCommitMessageSchema = z.object({
  description: z.string(),
  title: nonEmptyString,
}).strict();

export const GitCheckpointProposalSchema = z.object({
  amendability: z.discriminatedUnion("status", [
    z.object({ status: z.literal("available") }).strict(),
    z.object({ reason: nonEmptyString, status: z.literal("unavailable") }).strict(),
  ]).nullable().optional(),
  amendTargetMessage: GitCheckpointCommitMessageSchema.nullable().optional().default(null),
  amendTargetSha: checkpointSha.nullable(),
  baseCommit: checkpointSha.nullable(),
  changes: z.array(GitCheckpointFileChangeSchema),
  committedSha: checkpointSha.nullable(),
  description: z.string(),
  freshChanges: z.array(GitCheckpointFileChangeSchema).nullable().optional().default(null),
  /** Message a pending amend proposal offers for committing fresh instead; null when it offers no fresh choice. */
  freshCommitMessage: GitCheckpointCommitMessageSchema.nullable().optional().default(null),
  includeNewerAvailable: z.boolean(),
  unclaimedDirtAvailable: z.boolean().default(false).optional(),
  unclaimedDirt: z.object({
    changes: z.array(GitCheckpointFileChangeSchema),
    tree: checkpointSha,
  }).nullable().default(null).optional(),
  mode: z.enum(["amend", "commit"]),
  /**
   * A submodule's acceptance also records itself in `into`, the folder registering it: a pinned commits-mode submodule
   * bumps its pin, a patch-mode one commits its `patch` file. On a landed receipt, `failure` says why that record did not
   * happen. Later reads of a landed proposal omit it.
   */
  nestedRecord: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("bump"), into: nonEmptyString, failure: z.string().nullable() }).strict(),
    z.object({ kind: z.literal("patch"), into: nonEmptyString, patch: nonEmptyString, failure: z.string().nullable() }).strict(),
  ]).nullable().default(null).optional(),
  paths: checkpointPaths,
  proposalId: nonEmptyString,
  rootId: rootId.optional(),
  /** Title of the stack layer sealing this proposal. */
  sealedInLayer: z.string().nullable().default(null).optional(),
  /** Title of a lower stack layer that must land before this proposal can commit. */
  waitingForLayer: z.string().nullable().default(null).optional(),
  status: z.enum(["proposed", "committed", "rescinded", "superseded", "unavailable"]),
  supersededByProposalId: nonEmptyString.nullable(),
  supersededBySha: checkpointSha.nullable(),
  title: nonEmptyString,
  unavailableReason: z.string().nullable(),
  unavailableReasonCode: z.enum(["committed-outside-proposal"]).nullable().optional(),
});

export type GitCheckpointProposal = z.infer<typeof GitCheckpointProposalSchema>;

/** Landed proposals in commit order, and the first one that failed (later entries were not attempted). */
export const GitArcProposalCommitManyResultSchema = z.object({
  failed: z.object({ failure: GitArcFailureSchema, proposalId: nonEmptyString }).strict().nullable(),
  landed: z.array(GitCheckpointProposalSchema),
}).strict();
export type GitArcProposalCommitManyResult = z.infer<typeof GitArcProposalCommitManyResultSchema>;
