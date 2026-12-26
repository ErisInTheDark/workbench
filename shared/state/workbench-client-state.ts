/*
 * Exports:
 * - WorkbenchHarnessValue: provider identity.
 * - WorkbenchThemeValue: theme choices.
 * - WorkbenchEditorFontFamilyValue: editor font choices.
 * - WorkbenchFileOpenBehaviorValue: legacy single file opening policy, read only as a per-kind fallback.
 * - WorkbenchViewableFileOpenValue/WorkbenchOtherFileOpenValue: per-file-kind open destinations.
 * - WorkbenchTranscriptModeValue: transcript storage selection.
 * - WorkbenchGlobalPreference: typed global preference.
 * - WorkbenchProjectPreference: typed project override.
 * - WorkbenchLogicalProjectPreference: typed logical-project override, including list-valued settings.
 * - WorkbenchSidebarPreference: typed sidebar preference.
 * - WorkbenchFileDraftValue: recoverable file edits.
 * - WorkbenchFileDraftHistory/WorkbenchFileDraftHistoryFrame: persisted undo history of one file draft.
 * - WorkbenchComposerDraftValue: recoverable composer input.
 * - WorkbenchQuestionnaireDraftSource: the questions a status-row questionnaire's draft answers, kept beside it.
 * - WorkbenchQuestionnaireDraftValue: recoverable questionnaire answers.
 * - WorkbenchClientStateRecord: persisted browser state variants.
 * - WorkbenchClientStateIdentity: browser state addresses.
 * - WorkbenchClientStateMutation: put/delete intents.
 * - WorkbenchClientStateRecordSchema/WorkbenchClientStateIdentitySchema/WorkbenchClientStateMutationSchema: validate app-state writes.
 * - readWorkbenchLaunchSelection: prefer ordered launch selection over the legacy singleton project.
 * - WorkbenchClientStateAttachmentIdentity: composer or questionnaire attachment owner.
 * - workbenchClientStateAttachmentUrl: browser-scoped URL of one saved attachment's content; `/chunk` and `/complete` upload it.
 * - parseWorkbenchClientStateAttachmentUrl: the owner and attachment id such a URL names, or null.
 * - WorkbenchClientStateRows: schema-derived wire rows.
 * - createEmptyWorkbenchClientStateRows: one empty row list per admitted app-state table.
 * - WorkbenchClientStateResponse: versioned snapshots and deltas.
 * - WORKBENCH_BROWSER_STATE_HEADER: browser namespace header.
 * - isWorkbenchBrowserStateId: validate browser namespace.
 * - workbenchClientStateMutationPath: route for a record kind.
 * - workbenchClientStateMutationKinds: record kinds admitted by a route.
 * - WorkbenchProjectRemapSchema: validate project-address adoption.
 * - WorkbenchProjectRemap: daemon-scoped address adoption.
 * - WorkbenchDaemonRegistrationRequestSchema/WorkbenchDaemonRegistrationSchema: durable peer-to-browser registration mapping.
 * - WorkbenchClientStateProjectAliasesSchema: app-owned source-qualified canonical project addresses.
 * - modelGroupDisclosure records: browser-scoped model section visibility.
 * - hiddenLimitAllowance records: model allowances, by provider and lower-cased model name, this browser hides from usage surfaces.
 * - WorkbenchViewDockValue / viewDock records: each view's dock (a thread's, or a shell tab's), restored into the url when the
 *   view shows again.
 */
import { appStateClientTables } from "./workbench-app-state-schema.ts";
import type { SelectRow } from "../database/schema/schema-definition.ts";
import type { WorkbenchThreadComposerAttachmentDraft } from "../types.ts";
import { z } from "workbench-shared/schema";
import { GitPeerSyncModeSchema, type GitPeerSyncMode } from "../workbench/git/git-peer-contracts";
import {
  USER_NAME_MAX_LENGTH, type WorkbenchAgentNamesPlacement, type WorkbenchConfirmHoldMode, type WorkbenchSidebarFolderHeader,
  type WorkbenchThreadAnimationStyle,
} from "../workbench/settings/workbench-setting-definitions.ts";
import {
  MARK_TAG_COLORS,
  MARK_TAG_LIMIT,
  MARK_TAG_NAME_MAX_LENGTH,
  type MarkTag,
} from "../workbench/settings/mark-tags.ts";
import { WorkbenchProjectAliasSchema } from "../workbench/project/project-state.ts";
import { DaemonIdSchema, LogicalProjectIdSchema, type LogicalProjectId } from "../workbench/identity.ts";
import { ProviderKeySchema } from "../workbench/provider/provider-key.ts";
import {
  THREAD_DETAIL_IDS, THREAD_DETAIL_STATUSES, THREAD_DETAIL_SURFACES, type ThreadDetailHidden,
} from "../workbench/settings/thread-details.ts";
import {
  StatsPricingSchema,
  WorkbenchStatsRangeSchema,
  type StatsPricing,
  type WorkbenchStatsRange,
} from "../workbench/stats/workbench-stats-contract.ts";
import {
  PresentationDraftReferenceSchema,
  type PresentationDraftReference,
} from "./workbench-presentation-state.ts";

export const WorkbenchDaemonRegistrationRequestSchema = z.object({
  daemonId: DaemonIdSchema,
  attachedLocal: z.boolean(),
}).strict();
export const WorkbenchDaemonRegistrationSchema = z.object({
  id: z.string().min(1),
  daemonId: DaemonIdSchema.nullable(),
  kind: z.enum(["local", "remote"]),
}).strict();
export type WorkbenchDaemonRegistration = z.infer<typeof WorkbenchDaemonRegistrationSchema>;
export const WorkbenchClientStateProjectAliasesSchema = z.array(z.object({
  daemonRegistrationId: z.string().min(1),
  aliases: z.array(WorkbenchProjectAliasSchema),
}).strict()).default([]);

export const WorkbenchProjectRemapSchema = z.object({
  daemonRegistrationId: z.string().min(1).max(256),
  aliases: z.array(WorkbenchProjectAliasSchema).max(10_000),
}).strict();
export type WorkbenchProjectRemap = z.infer<typeof WorkbenchProjectRemapSchema>;

export type { ProviderKey as WorkbenchHarnessValue } from "../workbench/provider/provider-key.ts";
import type { ProviderKey as WorkbenchHarnessValue } from "../workbench/provider/provider-key.ts";
export type WorkbenchThemeValue = "default" | "magical-girl" | "winter";
export type WorkbenchEditorFontFamilyValue = "mono" | "sans" | "serif";
export type WorkbenchFileOpenBehaviorValue = "vscode" | "workbench" | "workbench-or-vscode";
export type WorkbenchViewableFileOpenValue = "vscode" | "workbench";
export type WorkbenchOtherFileOpenValue = "none" | "vscode";
export type WorkbenchTranscriptModeValue = "compare" | "json" | "sqlite";

export type WorkbenchGlobalPreference =
  | {
    key:
      | "composerLimitsDetailed"
      | "composerSpellCheck"
      | "editorSpellCheck"
      | "projectStatusCountsExpanded"
      | "projectsOpen"
      | "reactDevelopmentMode"
      | "reloadNecessaryOpen"
      | "showUnopenableFiles"
      | "sidebarCollapsed"
      | "threadCodeBlockWrap"
      | "threadAnimationPerParagraph"
      | "threadCodeDetails"
      | "threadGitArcProposalsOpen"
      | "threadModeDenials"
      | "threadUnknownToolCalls"
      | "threadVisOpen"
      | "userAway"
      | "voiceInputEnabled";
    value: boolean;
  }
  | { key: "editorFontFamily"; value: WorkbenchEditorFontFamilyValue }
  | { key: "appPort" | "editorFontSize" | "projectTimeGroupCount"; value: number }
  | { key: "fileOpenBehavior"; value: WorkbenchFileOpenBehaviorValue }
  | { key: "openMarkdownFilesWith" | "openSvgFilesWith"; value: WorkbenchViewableFileOpenValue }
  | { key: "openOtherFilesWith"; value: WorkbenchOtherFileOpenValue }
  | { key: "gitPeerSyncMode"; value: GitPeerSyncMode }
  | { key: "harness"; value: WorkbenchHarnessValue }
  | { key: "theme"; value: WorkbenchThemeValue }
  | { key: "transcriptProjectionMode"; value: WorkbenchTranscriptModeValue }
  | { key: "userName"; value: string }
  | { key: "markTags"; value: readonly MarkTag[] }
  | { key: "threadDetailsHidden"; value: readonly ThreadDetailHidden[] }
  | { key: "statsPricing"; value: StatsPricing }
  | { key: "statsRange"; value: WorkbenchStatsRange }
  | { key: "threadAnimationStyle"; value: WorkbenchThreadAnimationStyle }
  | { key: "agentNames"; value: WorkbenchAgentNamesPlacement }
  | { key: "sidebarFolderHeader"; value: WorkbenchSidebarFolderHeader }
  | { key: "confirmHolds"; value: WorkbenchConfirmHoldMode };

export type WorkbenchProjectPreference =
  | { enabled: boolean; key: "composerSpellCheck" | "editorSpellCheck" | "showUnopenableFiles" | "threadCodeBlockWrap" | "threadCodeDetails"; value: boolean }
  | { enabled: boolean; key: "editorFontFamily"; value: WorkbenchEditorFontFamilyValue }
  | { enabled: boolean; key: "editorFontSize"; value: number }
  | { enabled: boolean; key: "fileOpenBehavior"; value: WorkbenchFileOpenBehaviorValue }
  | { enabled: boolean; key: "openMarkdownFilesWith" | "openSvgFilesWith"; value: WorkbenchViewableFileOpenValue }
  | { enabled: boolean; key: "openOtherFilesWith"; value: WorkbenchOtherFileOpenValue }
  | { enabled: boolean; key: "gitPeerSyncMode"; value: GitPeerSyncMode }
  | { enabled: boolean; key: "theme"; value: WorkbenchThemeValue }
  | { enabled: boolean; key: "userName"; value: string };

/** Logical projects also override list-valued settings, which the older daemon-scoped project rows never stored. */
export type WorkbenchLogicalProjectPreference =
  | WorkbenchProjectPreference
  | { enabled: boolean; key: "markTags"; value: readonly MarkTag[] };

export type WorkbenchSidebarPreference =
  | { key: "projectTimeGroupCount" | "settledThreadItemLimit"; value: number }
  | {
    key:
      | "browseSessionsOpen"
      | "explorerOpen"
      | "pinnedStatusCountsExpanded"
      | "pinnedThreadsOpen"
      | "projectStatusCountsExpanded"
      | "projectsOpen"
      | "reloadNecessaryOpen"
      | "settledThreadsOpen"
      | "sidebarCollapsed"
      | "threadsOpen";
    value: boolean;
  };

interface DaemonScoped {
  daemonRegistrationId: string;
}

interface ProjectScoped extends DaemonScoped {
  projectId: string;
}

export type WorkbenchFileDraftHistoryFrame =
  | { kind: "snapshot"; content: string; timestamp: number }
  | { kind: "patch"; start: number; deletedText: string; insertedText: string; timestamp: number };

/** Undo history leading to the draft's content; frames replay from the first snapshot. */
export interface WorkbenchFileDraftHistory {
  currentIndex: number;
  frames: WorkbenchFileDraftHistoryFrame[];
}

export interface WorkbenchFileDraftValue {
  baselineContent: string;
  content: string;
  expectedMtimeMs: number | null;
  headContent: string | null;
  mode: "plain" | "rich";
  /** Absent from older clients; a draft saved without history keeps none. */
  history?: WorkbenchFileDraftHistory;
}

export interface WorkbenchComposerDraftValue {
  attachments: WorkbenchThreadComposerAttachmentDraft[];
  /** `null` is the old-client preserve sentinel; projected records always return an array. */
  references?: PresentationDraftReference[] | null;
  text: string;
  updatedAt: number;
}

/** What a status-row questionnaire's draft answers, kept so the app can still show it once its daemon forgot the questionnaire. */
export interface WorkbenchQuestionnaireDraftSource {
  /** Where it was asked in its thread; null when the thread had nothing to jump to. */
  askedAfterItemId: string | null;
  questions: Array<{ id: string; header: string; question: string; options: Array<{ label: string; description: string }> }>;
}

export interface WorkbenchQuestionnaireDraftValue {
  attachments: WorkbenchThreadComposerAttachmentDraft[];
  customValues: Record<string, string>;
  selectedValues: Record<string, string[]>;
  /** Absent from composer drafts and from apps that predate kept questionnaires. */
  source?: WorkbenchQuestionnaireDraftSource | null;
  updatedAt: number;
}

/** One view's dock: its tabs as its url writes them, and how it shows. */
export interface WorkbenchViewDockValue {
  tabs: string;
  open: boolean;
  edge: "right" | "bottom";
  mode: "dock" | "theatre" | "full";
  width: number;
  height: number;
}

export type WorkbenchClientStateRecord =
  | { kind: "modelPreference"; harness: WorkbenchHarnessValue; modelId: string; favourite: boolean }
  | { kind: "modelGroupDisclosure"; groupId: string; open: boolean }
  | { kind: "hiddenLimitAllowance"; harness: WorkbenchHarnessValue; models: string }
  | { kind: "globalPreference"; preference: WorkbenchGlobalPreference }
  | { kind: "logicalProjectPreference"; logicalProjectId: LogicalProjectId; preference: WorkbenchLogicalProjectPreference }
  | (ProjectScoped & { kind: "projectPreference"; preference: WorkbenchProjectPreference })
  | (ProjectScoped & { kind: "sidebarPreference"; preference: WorkbenchSidebarPreference })
  | (ProjectScoped & { folderId: string; kind: "sidebarFolder"; scope: "pinned" | "thread" })
  | (ProjectScoped & { kind: "expandedDirectory"; path: string })
  | (ProjectScoped & { kind: "fileDraft"; path: string; value: WorkbenchFileDraftValue })
  | (ProjectScoped & { kind: "composerDraft"; threadId: string; value: WorkbenchComposerDraftValue })
  | (ProjectScoped & { kind: "questionnaireDraft"; requestKey: string; threadId: string; value: WorkbenchQuestionnaireDraftValue })
  | { kind: "lastProjectSelection"; selectedProjectIds: LogicalProjectId[] | null }
  | (DaemonScoped & { kind: "lastLaunchTarget"; projectId: string })
  | { kind: "viewDock"; view: string; value: WorkbenchViewDockValue };

export type WorkbenchClientStateIdentity =
  | { kind: "modelPreference"; harness: WorkbenchHarnessValue; modelId: string }
  | { kind: "modelGroupDisclosure"; groupId: string }
  | { kind: "hiddenLimitAllowance"; harness: WorkbenchHarnessValue; models: string }
  | { kind: "globalPreference"; key: WorkbenchGlobalPreference["key"] }
  | { kind: "logicalProjectPreference"; logicalProjectId: LogicalProjectId; key: WorkbenchLogicalProjectPreference["key"] }
  | (ProjectScoped & { key: WorkbenchProjectPreference["key"]; kind: "projectPreference" })
  | (ProjectScoped & { key: WorkbenchSidebarPreference["key"]; kind: "sidebarPreference" })
  | (ProjectScoped & { folderId: string; kind: "sidebarFolder"; scope: "pinned" | "thread" })
  | (ProjectScoped & { kind: "expandedDirectory"; path: string })
  | (ProjectScoped & { kind: "fileDraft"; path: string })
  | (ProjectScoped & { kind: "composerDraft"; threadId: string })
  | (ProjectScoped & { kind: "questionnaireDraft"; requestKey: string; threadId: string })
  | { kind: "lastProjectSelection" }
  | { kind: "lastLaunchTarget" }
  | { kind: "viewDock"; view: string };

export function readWorkbenchLaunchSelection(
  records: readonly WorkbenchClientStateRecord[],
): readonly LogicalProjectId[] | string | null | undefined {
  const selection = records.find(record => record.kind === "lastProjectSelection");
  if (selection) return selection.selectedProjectIds;
  return records.find(record => record.kind === "lastLaunchTarget")?.projectId;
}

export type WorkbenchClientStateRows = {
  -readonly [Name in keyof typeof appStateClientTables]: SelectRow<(typeof appStateClientTables)[Name]>[];
};

export function createEmptyWorkbenchClientStateRows(): WorkbenchClientStateRows {
  return Object.fromEntries(Object.keys(appStateClientTables).map(name => [name, []])) as unknown as WorkbenchClientStateRows;
}

interface WorkbenchClientStateVersion {
  attachmentsAsUrls?: boolean;
  daemonRegistrationId: string;
  registrations?: z.infer<typeof WorkbenchDaemonRegistrationSchema>[];
  projectAliases?: z.infer<typeof WorkbenchClientStateProjectAliasesSchema>;
  oldestAvailableRevision: number;
  revision: number;
}

export type WorkbenchClientStateResponse =
  | (WorkbenchClientStateVersion & { kind: "snapshot"; rows: WorkbenchClientStateRows })
  | (WorkbenchClientStateVersion & { kind: "delta"; rows: WorkbenchClientStateRows });

export type WorkbenchClientStateMutation =
  | { action: "put"; record: WorkbenchClientStateRecord }
  | { action: "delete"; identity: WorkbenchClientStateIdentity };

const address = z.string().min(1);
const preferenceBoolean = z.object({
  key: z.enum([
    "composerSpellCheck", "editorSpellCheck", "projectStatusCountsExpanded", "projectsOpen",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "threadAnimationPerParagraph", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "threadModeDenials", "threadUnknownToolCalls", "voiceInputEnabled", "composerLimitsDetailed", "userAway",
  ]),
  value: z.boolean(),
});
const ViewableFileOpenSchema = z.enum(["vscode", "workbench"]);
const OtherFileOpenSchema = z.enum(["none", "vscode"]);
const UserNameSchema = z.string().max(USER_NAME_MAX_LENGTH);
const ThreadAnimationStyleSchema = z.enum(["soft", "calm", "ink", "pop", "glide", "glow", "typewriter"]);
const MarkTagsSchema = z.array(z.object({
  color: z.enum(MARK_TAG_COLORS),
  name: z.string().trim().min(1).max(MARK_TAG_NAME_MAX_LENGTH),
}).strict()).max(MARK_TAG_LIMIT)
  .refine(tags => new Set(tags.map(tag => tag.name)).size === tags.length, "Mark tag names must be unique.");
const ThreadDetailsHiddenSchema = z.array(z.object({
  surface: z.enum(THREAD_DETAIL_SURFACES),
  status: z.enum(THREAD_DETAIL_STATUSES),
  detail: z.enum(THREAD_DETAIL_IDS),
}).strict()).max(THREAD_DETAIL_SURFACES.length * THREAD_DETAIL_STATUSES.length * THREAD_DETAIL_IDS.length);
const GlobalPreferenceSchema = z.union([
  preferenceBoolean,
  z.object({ key: z.literal("editorFontFamily"), value: z.enum(["mono", "sans", "serif"]) }),
  z.object({ key: z.enum(["appPort", "editorFontSize", "projectTimeGroupCount"]), value: z.number() }),
  z.object({ key: z.literal("fileOpenBehavior"), value: z.enum(["vscode", "workbench", "workbench-or-vscode"]) }),
  z.object({ key: z.enum(["openMarkdownFilesWith", "openSvgFilesWith"]), value: ViewableFileOpenSchema }),
  z.object({ key: z.literal("openOtherFilesWith"), value: OtherFileOpenSchema }),
  z.object({ key: z.literal("gitPeerSyncMode"), value: GitPeerSyncModeSchema }),
  z.object({ key: z.literal("harness"), value: ProviderKeySchema }),
  z.object({ key: z.literal("theme"), value: z.enum(["default", "magical-girl", "winter"]) }),
  z.object({ key: z.literal("transcriptProjectionMode"), value: z.enum(["compare", "json", "sqlite"]) }),
  z.object({ key: z.literal("userName"), value: UserNameSchema }),
  z.object({ key: z.literal("markTags"), value: MarkTagsSchema }),
  z.object({ key: z.literal("threadDetailsHidden"), value: ThreadDetailsHiddenSchema }),
  z.object({ key: z.literal("threadAnimationStyle"), value: ThreadAnimationStyleSchema }),
  z.object({ key: z.literal("agentNames"), value: z.enum(["prominent", "tooltips"]) }),
  z.object({ key: z.literal("sidebarFolderHeader"), value: z.enum(["row", "heading"]) }),
  z.object({ key: z.literal("confirmHolds"), value: z.enum(["normal", "short", "modifier"]) }),
  z.object({ key: z.literal("statsPricing"), value: StatsPricingSchema }),
  z.object({ key: z.literal("statsRange"), value: WorkbenchStatsRangeSchema }),
]);
const ProjectPreferenceSchema = z.union([
  z.object({ enabled: z.boolean(), key: z.enum([
    "composerSpellCheck", "editorSpellCheck", "showUnopenableFiles", "threadCodeBlockWrap", "threadCodeDetails",
  ]), value: z.boolean() }),
  z.object({ enabled: z.boolean(), key: z.literal("editorFontFamily"), value: z.enum(["mono", "sans", "serif"]) }),
  z.object({ enabled: z.boolean(), key: z.literal("editorFontSize"), value: z.number() }),
  z.object({ enabled: z.boolean(), key: z.literal("fileOpenBehavior"), value: z.enum(["vscode", "workbench", "workbench-or-vscode"]) }),
  z.object({ enabled: z.boolean(), key: z.enum(["openMarkdownFilesWith", "openSvgFilesWith"]), value: ViewableFileOpenSchema }),
  z.object({ enabled: z.boolean(), key: z.literal("openOtherFilesWith"), value: OtherFileOpenSchema }),
  z.object({ enabled: z.boolean(), key: z.literal("gitPeerSyncMode"), value: GitPeerSyncModeSchema }),
  z.object({ enabled: z.boolean(), key: z.literal("theme"), value: z.enum(["default", "magical-girl", "winter"]) }),
  z.object({ enabled: z.boolean(), key: z.literal("userName"), value: UserNameSchema }),
]);
const LogicalProjectPreferenceSchema = z.union([
  ProjectPreferenceSchema,
  z.object({ enabled: z.boolean(), key: z.literal("markTags"), value: MarkTagsSchema }),
]);
const SidebarPreferenceSchema = z.union([
  z.object({ key: z.enum(["projectTimeGroupCount", "settledThreadItemLimit"]), value: z.number() }),
  z.object({ key: z.enum([
    "browseSessionsOpen", "explorerOpen", "pinnedStatusCountsExpanded", "pinnedThreadsOpen",
    "projectStatusCountsExpanded", "projectsOpen", "reloadNecessaryOpen", "settledThreadsOpen",
    "sidebarCollapsed", "threadsOpen",
  ]), value: z.boolean() }),
]);
const projectAddress = { daemonRegistrationId: address, projectId: address };
const projectPreferenceKeys = [
  "composerSpellCheck", "editorSpellCheck", "showUnopenableFiles", "threadCodeBlockWrap",
  "threadCodeDetails", "editorFontFamily", "editorFontSize", "fileOpenBehavior",
  "theme", "gitPeerSyncMode", "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName",
] as const satisfies readonly WorkbenchProjectPreference["key"][];
const logicalProjectPreferenceKeys = [
  ...projectPreferenceKeys, "markTags",
] as const satisfies readonly WorkbenchLogicalProjectPreference["key"][];
const attachment = z.union([
  z.object({ id: address, kind: z.literal("file"), url: z.string(), name: z.string().min(1),
    bytes: z.number().int().nonnegative(), mediaType: z.string().min(1) }),
  z.object({ id: address, kind: z.literal("projectFile"), name: z.string().min(1), path: z.string().min(1),
    bytes: z.number().int().nonnegative() }),
  z.object({ id: address, kind: z.literal("image").optional(), url: z.string() }),
]);
const hiddenLimitAllowance = { harness: ProviderKeySchema, models: z.string().min(1).max(40) };

export const WorkbenchClientStateRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("modelPreference"), harness: ProviderKeySchema,
    modelId: z.string(), favourite: z.boolean() }),
  z.object({ kind: z.literal("modelGroupDisclosure"), groupId: z.string().min(1).max(600), open: z.boolean() }),
  z.object({ kind: z.literal("hiddenLimitAllowance"), ...hiddenLimitAllowance }),
  z.object({ kind: z.literal("globalPreference"), preference: GlobalPreferenceSchema }),
  z.object({ kind: z.literal("logicalProjectPreference"), logicalProjectId: LogicalProjectIdSchema,
    preference: LogicalProjectPreferenceSchema }),
  z.object({ kind: z.literal("projectPreference"), ...projectAddress,
    preference: ProjectPreferenceSchema }),
  z.object({ kind: z.literal("sidebarPreference"), ...projectAddress,
    preference: SidebarPreferenceSchema }),
  z.object({ kind: z.literal("sidebarFolder"), ...projectAddress, folderId: address,
    scope: z.enum(["pinned", "thread"]) }),
  z.object({ kind: z.literal("expandedDirectory"), ...projectAddress, path: z.string() }),
  z.object({ kind: z.literal("fileDraft"), ...projectAddress, path: z.string(),
    value: z.object({
      baselineContent: z.string(), content: z.string(),
      expectedMtimeMs: z.number().nullable(), headContent: z.string().nullable(),
      mode: z.enum(["plain", "rich"]),
      history: z.object({
        currentIndex: z.number().int().nonnegative(),
        frames: z.array(z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("snapshot"), content: z.string(), timestamp: z.number() }),
          z.object({ kind: z.literal("patch"), start: z.number().int().nonnegative(), deletedText: z.string(),
            insertedText: z.string(), timestamp: z.number() }),
        ])).min(1),
      }).refine(history => history.currentIndex < history.frames.length && history.frames[0]?.kind === "snapshot",
        "History must start with a snapshot and point inside its frames.").optional(),
    }) }),
  z.object({ kind: z.literal("composerDraft"), ...projectAddress, threadId: address,
    value: z.object({ attachments: z.array(attachment),
      references: z.array(PresentationDraftReferenceSchema).max(200).nullable().default(null),
      text: z.string(), updatedAt: z.number() }) }),
  z.object({ kind: z.literal("questionnaireDraft"), ...projectAddress, threadId: address,
    requestKey: address, value: z.object({
      attachments: z.array(attachment),
      customValues: z.record(address, z.string()),
      selectedValues: z.record(address, z.array(z.string())),
      source: z.object({
        askedAfterItemId: address.nullable(),
        questions: z.array(z.object({
          id: address, header: z.string(), question: z.string(),
          options: z.array(z.object({ label: z.string(), description: z.string() })),
        })).min(1).max(100),
      }).nullable().default(null),
      updatedAt: z.number(),
    }) }),
  z.object({
    kind: z.literal("lastProjectSelection"),
    selectedProjectIds: z.array(LogicalProjectIdSchema).max(10_000).nullable(),
  }),
  z.object({ kind: z.literal("lastLaunchTarget"), daemonRegistrationId: address,
    projectId: address }),
  z.object({ kind: z.literal("viewDock"), view: address.max(4_000), value: z.object({
    tabs: z.string().max(20_000), open: z.boolean(), edge: z.enum(["right", "bottom"]), mode: z.enum(["dock", "theatre", "full"]),
    width: z.number().int().nonnegative(), height: z.number().int().nonnegative(),
  }) }),
]);

export const WorkbenchClientStateIdentitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("modelPreference"), harness: ProviderKeySchema, modelId: z.string() }),
  z.object({ kind: z.literal("modelGroupDisclosure"), groupId: z.string().min(1).max(600) }),
  z.object({ kind: z.literal("hiddenLimitAllowance"), ...hiddenLimitAllowance }),
  z.object({ kind: z.literal("globalPreference"), key: z.enum([
    "composerSpellCheck", "editorSpellCheck", "projectStatusCountsExpanded", "projectsOpen",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen", "voiceInputEnabled",
    "editorFontFamily", "appPort", "editorFontSize", "projectTimeGroupCount", "fileOpenBehavior",
    "harness", "theme", "transcriptProjectionMode", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway", "threadDetailsHidden", "agentNames", "sidebarFolderHeader", "confirmHolds",
  ]) }),
  z.object({ kind: z.literal("logicalProjectPreference"), logicalProjectId: LogicalProjectIdSchema,
    key: z.enum(logicalProjectPreferenceKeys) }),
  z.object({ kind: z.literal("projectPreference"), ...projectAddress,
    key: z.enum(projectPreferenceKeys) }),
  z.object({ kind: z.literal("sidebarPreference"), ...projectAddress,
    key: z.enum(["projectTimeGroupCount", "settledThreadItemLimit", "browseSessionsOpen", "explorerOpen",
      "pinnedStatusCountsExpanded", "pinnedThreadsOpen", "projectStatusCountsExpanded", "projectsOpen",
      "reloadNecessaryOpen", "settledThreadsOpen", "sidebarCollapsed", "threadsOpen"]) }),
  z.object({ kind: z.literal("sidebarFolder"), ...projectAddress, folderId: address,
    scope: z.enum(["pinned", "thread"]) }),
  z.object({ kind: z.literal("expandedDirectory"), ...projectAddress, path: z.string() }),
  z.object({ kind: z.literal("fileDraft"), ...projectAddress, path: z.string() }),
  z.object({ kind: z.literal("composerDraft"), ...projectAddress, threadId: address }),
  z.object({ kind: z.literal("questionnaireDraft"), ...projectAddress, threadId: address,
    requestKey: address }),
  z.object({ kind: z.literal("lastProjectSelection") }),
  z.object({ kind: z.literal("lastLaunchTarget") }),
  z.object({ kind: z.literal("viewDock"), view: address.max(4_000) }),
]);

export const WorkbenchClientStateMutationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("put"), record: WorkbenchClientStateRecordSchema }),
  z.object({ action: z.literal("delete"), identity: WorkbenchClientStateIdentitySchema }),
]);

export type WorkbenchClientStateAttachmentIdentity = Extract<
  WorkbenchClientStateIdentity,
  { kind: "composerDraft" | "questionnaireDraft" }
>;

export function workbenchClientStateAttachmentUrl(
  browserStateId: string,
  identity: WorkbenchClientStateAttachmentIdentity,
  attachmentId: string,
) {
  const query = new URLSearchParams({
    attachmentId,
    browserStateId,
    daemonRegistrationId: identity.daemonRegistrationId,
    kind: identity.kind,
    projectId: identity.projectId,
    threadId: identity.threadId,
    ...("requestKey" in identity ? { requestKey: identity.requestKey } : {}),
  });
  return `${WORKBENCH_CLIENT_STATE_ATTACHMENT_PATH}?${query}`;
}

const WORKBENCH_CLIENT_STATE_ATTACHMENT_PATH = "/api/workbench-client-state/attachment";
const attachmentUrlQuery = z.object({
  attachmentId: address, browserStateId: z.string().min(1),
  daemonRegistrationId: address, projectId: address, threadId: address,
}).and(z.union([
  z.object({ kind: z.literal("composerDraft") }),
  z.object({ kind: z.literal("questionnaireDraft"), requestKey: address }),
]));

export function parseWorkbenchClientStateAttachmentUrl(url: string): {
  browserStateId: string; attachmentId: string; owner: WorkbenchClientStateAttachmentIdentity;
} | null {
  const parsed = new URL(url, "http://localhost");
  if (parsed.pathname !== WORKBENCH_CLIENT_STATE_ATTACHMENT_PATH) return null;
  const query = attachmentUrlQuery.safeParse(Object.fromEntries(parsed.searchParams));
  if (!query.success) return null;
  const { attachmentId, browserStateId, daemonRegistrationId, projectId, threadId } = query.data;
  return {
    attachmentId, browserStateId,
    owner: query.data.kind === "composerDraft"
      ? { kind: "composerDraft", daemonRegistrationId, projectId, threadId }
      : { kind: "questionnaireDraft", daemonRegistrationId, projectId, threadId, requestKey: query.data.requestKey },
  };
}

export const WORKBENCH_BROWSER_STATE_HEADER = "x-workbench-browser-state-id";
const WORKBENCH_BROWSER_STATE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isWorkbenchBrowserStateId(value: string): boolean {
  return WORKBENCH_BROWSER_STATE_ID_PATTERN.test(value);
}

const mutationPathByKind = {
  modelPreference: "/api/workbench-client-state/model-preference",
  modelGroupDisclosure: "/api/workbench-client-state/model-group-disclosure",
  hiddenLimitAllowance: "/api/workbench-client-state/hidden-limit-allowance",
  composerDraft: "/api/workbench-client-state/composer-draft",
  expandedDirectory: "/api/workbench-client-state/expanded-directory",
  fileDraft: "/api/workbench-client-state/file-draft",
  globalPreference: "/api/workbench-client-state/global-preference",
  logicalProjectPreference: "/api/workbench-client-state/project-preference",
  lastProjectSelection: "/api/workbench-client-state/launch-target",
  lastLaunchTarget: "/api/workbench-client-state/launch-target",
  projectPreference: "/api/workbench-client-state/project-preference",
  questionnaireDraft: "/api/workbench-client-state/questionnaire-draft",
  sidebarFolder: "/api/workbench-client-state/sidebar-folder",
  sidebarPreference: "/api/workbench-client-state/sidebar-preference",
  viewDock: "/api/workbench-client-state/view-dock",
} as const satisfies Record<WorkbenchClientStateRecord["kind"], string>;

const mutationKindsByPath = new Map<string, WorkbenchClientStateRecord["kind"][]>();
for (const [kind, path] of Object.entries(mutationPathByKind)) {
  const kinds = mutationKindsByPath.get(path) ?? [];
  kinds.push(kind as WorkbenchClientStateRecord["kind"]);
  mutationKindsByPath.set(path, kinds);
}

export function workbenchClientStateMutationPath(kind: WorkbenchClientStateRecord["kind"]) {
  return mutationPathByKind[kind];
}

export function workbenchClientStateMutationKinds(path: string) {
  return mutationKindsByPath.get(path) as readonly WorkbenchClientStateRecord["kind"][] | undefined;
}
