/*
 * Exports:
 * - WorkbenchTheme: available themes.
 * - WorkbenchThreadAnimationStyle: how streamed thread text, items and blocks animate in.
 * - WorkbenchAgentNamesPlacement: how prominently agents' names show.
 * - WorkbenchSidebarFolderHeader: how a closed sidebar folder's header draws.
 * - WorkbenchConfirmHoldMode: how hold-to-confirm controls confirm.
 * - WorkbenchEditorFontFamily: editor font choices.
 * - WorkbenchViewableFileOpenDestination: where a file kind with a Workbench view opens.
 * - WorkbenchOtherFileOpenDestination: where files without a Workbench view open.
 * - WorkbenchFileOpenSettingKey: per-file-kind open destination settings.
 * - WorkbenchFileOpenPolicy: every per-file-kind open destination.
 * - WORKBENCH_FILE_OPEN_SETTING_KEYS: file kind to its open destination setting.
 * - WorkbenchSettingKey: configurable setting identities.
 * - WorkbenchGlobalOnlySettingKey/WorkbenchProjectSettingKey/isWorkbenchGlobalOnlySettingKey: which settings projects may override.
 * - WorkbenchGlobalSettings: global preference values.
 * - USER_NAME_MAX_LENGTH: longest stored user name.
 * - WorkbenchSettingDefinition: setting control metadata.
 * - WORKBENCH_SETTING_DEFINITIONS: shared settings controls and search metadata.
 */
import type { GitPeerSyncMode } from "../git/git-peer-contracts";
import type { WorkbenchFileKind } from "../project/tree-utils";
import type { MarkTag } from "./mark-tags";
import type { ThreadDetailHidden } from "./thread-details";

export type WorkbenchTheme = "default" | "magical-girl" | "winter";
export type WorkbenchThreadAnimationStyle = "soft" | "calm" | "ink" | "pop" | "glide" | "glow" | "typewriter";
export type WorkbenchAgentNamesPlacement = "prominent" | "tooltips";
export type WorkbenchSidebarFolderHeader = "row" | "heading";
/** How hold-to-confirm controls confirm: the timed hold, a third of it, or a click with the platform modifier held. */
export type WorkbenchConfirmHoldMode = "normal" | "short" | "modifier";
export type WorkbenchEditorFontFamily = "sans" | "serif" | "mono";
export type WorkbenchViewableFileOpenDestination = "workbench" | "vscode";
export type WorkbenchOtherFileOpenDestination = "vscode" | "none";
export type WorkbenchFileOpenSettingKey = "openMarkdownFilesWith" | "openSvgFilesWith" | "openOtherFilesWith";
export type WorkbenchSettingKey =
  | "theme" | "editorFontFamily" | "editorSpellCheck" | "composerSpellCheck"
  | "editorFontSize" | WorkbenchFileOpenSettingKey | "gitPeerSyncMode"
  | "showUnopenableFiles" | "threadAnimationStyle" | "threadAnimationPerParagraph" | "threadCodeBlockWrap" | "threadCodeDetails"
  | "threadModeDenials" | "threadUnknownToolCalls" | "userName" | "markTags" | "threadDetailsHidden" | "agentNames"
  | "sidebarFolderHeader" | "confirmHolds";

const GLOBAL_ONLY_SETTING_KEYS = [
  "threadAnimationStyle", "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "threadDetailsHidden",
  "agentNames", "sidebarFolderHeader", "confirmHolds",
] as const;
/** Personal preferences that projects never override. */
export type WorkbenchGlobalOnlySettingKey = typeof GLOBAL_ONLY_SETTING_KEYS[number];
export type WorkbenchProjectSettingKey = Exclude<WorkbenchSettingKey, WorkbenchGlobalOnlySettingKey>;

export function isWorkbenchGlobalOnlySettingKey(key: WorkbenchSettingKey): key is WorkbenchGlobalOnlySettingKey {
  return (GLOBAL_ONLY_SETTING_KEYS as readonly WorkbenchSettingKey[]).includes(key);
}

export const WORKBENCH_FILE_OPEN_SETTING_KEYS = {
  markdown: "openMarkdownFilesWith",
  svg: "openSvgFilesWith",
  other: "openOtherFilesWith",
} as const satisfies Record<WorkbenchFileKind | "other", WorkbenchFileOpenSettingKey>;

export interface WorkbenchGlobalSettings {
  /** Where agents' names show: leading titles in rows, tabs and thread links, or only in hover cards. */
  agentNames: WorkbenchAgentNamesPlacement;
  composerSpellCheck: boolean;
  confirmHolds: WorkbenchConfirmHoldMode;
  editorFontFamily: WorkbenchEditorFontFamily;
  editorFontSize: number;
  editorSpellCheck: boolean;
  openMarkdownFilesWith: WorkbenchViewableFileOpenDestination;
  openOtherFilesWith: WorkbenchOtherFileOpenDestination;
  openSvgFilesWith: WorkbenchViewableFileOpenDestination;
  gitPeerSyncMode: GitPeerSyncMode;
  /** Suggest-mode tags in keybind order: position 0 is Alt+1, position 9 is Alt+0. */
  markTags: readonly MarkTag[];
  showUnopenableFiles: boolean;
  /** How a closed sidebar folder's header draws: like a thread with its details, or one quiet heading line. */
  sidebarFolderHeader: WorkbenchSidebarFolderHeader;
  theme: WorkbenchTheme;
  threadAnimationStyle: WorkbenchThreadAnimationStyle;
  /** Streaming text reveals block by block: each block shows once complete, headings and containers with their first complete content. */
  threadAnimationPerParagraph: boolean;
  threadCodeBlockWrap: boolean;
  threadCodeDetails: boolean;
  /** Details sidebar rows, subagent tabs and closed folders leave out, per status. */
  threadDetailsHidden: readonly ThreadDetailHidden[];
  /** Show tool calls a workflow mode or lock refused. */
  threadModeDenials: boolean;
  /** Show calls to tools the provider does not have. */
  threadUnknownToolCalls: boolean;
  /** Signs new markdown comments; empty leaves them unsigned. */
  userName: string;
}

export const USER_NAME_MAX_LENGTH = 40;

export type WorkbenchFileOpenPolicy = Pick<WorkbenchGlobalSettings, WorkbenchFileOpenSettingKey>;

export type WorkbenchSettingDefinition<K extends WorkbenchSettingKey = WorkbenchSettingKey> = {
  columns?: "one" | "two";
  description: string;
  key: K;
  label: string;
  /** Longest value a text control accepts. */
  maxLength?: number;
  options?: Array<{ description: string; label: string; value: WorkbenchGlobalSettings[K] }>;
  /** Shown by an empty text control. */
  placeholder?: string;
  type: "boolean" | "markTags" | "number" | "select" | "text" | "threadDetails";
};

export const WORKBENCH_SETTING_DEFINITIONS: { [K in WorkbenchSettingKey]: WorkbenchSettingDefinition<K> } = {
  agentNames: {
    description: "", key: "agentNames", label: "Agent names", type: "select",
    options: [
      { description: "Names lead titles in thread rows, tabs and thread links.", label: "Before titles", value: "prominent" },
      { description: "Rows, tabs and thread links show titles; hover cards still name the agent.", label: "In hover cards only", value: "tooltips" },
    ],
  },
  sidebarFolderHeader: {
    description: "", key: "sidebarFolderHeader", label: "Folder header", type: "select",
    options: [
      { description: "Two lines with the folder's status and details.", label: "Like a thread", value: "row" },
      { description: "One quiet line with its top status and thread count.", label: "Heading", value: "heading" },
    ],
  },
  gitPeerSyncMode: {
    description: "Default for Pull, across devices and from upstream. Hold Shift to use the other mode once.",
    key: "gitPeerSyncMode", label: "Git sync", type: "select",
    options: [
      { label: "Merge", value: "merge", description: "Preserve both histories. Divergent work adds a merge commit here." },
      { label: "Rebase", value: "rebase", description: "Replay unpublished local work onto incoming commits. Published work is never rewritten." },
    ],
  },
  composerSpellCheck: { description: "Controls spellcheck in thread composers and questionnaire text answers.", key: "composerSpellCheck", label: "Composer spellcheck", type: "boolean" },
  confirmHolds: {
    description: "How buttons that guard risky actions confirm.", key: "confirmHolds", label: "Confirm buttons", type: "select",
    options: [
      { description: "Press and hold until the button fills.", label: "Normal", value: "normal" },
      { description: "Hold a third as long.", label: "Short", value: "short" },
      { description: "Buttons marked with a diamond confirm on a modifier click or modifier+Enter; touch still holds.", label: "Hold Ctrl", value: "modifier" },
    ],
  },
  editorFontFamily: {
    description: "Controls the body font used by the rich markdown editor.", key: "editorFontFamily", label: "Markdown editor font", type: "select",
    options: [
      { description: "Agentic default for technical editing.", label: "Sans", value: "sans" },
      { description: "Story-writing style with a literary feel.", label: "Serif", value: "serif" },
      { description: "Code-adjacent and compact.", label: "Mono", value: "mono" },
    ],
  },
  editorFontSize: { description: "Controls editor and thread text scale.", key: "editorFontSize", label: "Text size", type: "number" },
  markTags: {
    description: "Tags that underline words in suggest mode. Each one's number is its Alt shortcut; drag to reorder.",
    key: "markTags", label: "Mark tags", type: "markTags",
  },
  openMarkdownFilesWith: {
    description: "Rich text editor.", key: "openMarkdownFilesWith", label: "Markdown", type: "select",
    options: [
      { description: "Edit as rich text in Workbench.", label: "Workbench", value: "workbench" },
      { description: "Ask the local server to open the file in VS Code.", label: "VS Code", value: "vscode" },
    ],
  },
  openSvgFilesWith: {
    description: "Preview and code editor.", key: "openSvgFilesWith", label: "SVG", type: "select",
    options: [
      { description: "Edit in the Workbench preview and code editor.", label: "Workbench", value: "workbench" },
      { description: "Ask the local server to open the file in VS Code.", label: "VS Code", value: "vscode" },
    ],
  },
  openOtherFilesWith: {
    description: "Files without a Workbench view.", key: "openOtherFilesWith", label: "Other files", type: "select",
    options: [
      { description: "Ask the local server to open the file in VS Code.", label: "VS Code", value: "vscode" },
      { description: "Ignore links to these files.", label: "Ignore", value: "none" },
    ],
  },
  showUnopenableFiles: { description: "Controls whether the project sidebar shows files Workbench cannot open directly.", key: "showUnopenableFiles", label: "Show unsupported files", type: "boolean" },
  threadAnimationPerParagraph: {
    description: "", key: "threadAnimationPerParagraph", label: "Stream in as", type: "select",
    options: [
      { description: "Hold each block until it is complete.", label: "Blocks", value: true },
      { description: "Reveal text word by word as it arrives.", label: "Tokens", value: false },
    ],
  },
  threadAnimationStyle: {
    description: "", key: "threadAnimationStyle", label: "Thread animation", type: "select",
    options: [
      { description: "Words lift and unblur; blocks open their space first.", label: "Soft rise", value: "soft" },
      { description: "Plain fades with minimal motion.", label: "Calm", value: "calm" },
      { description: "Long soft fades that leave a gradient trailing edge.", label: "Ink", value: "ink" },
      { description: "Words pop in with a tiny overshoot.", label: "Pop", value: "pop" },
      { description: "Words slide in; items wipe in from the top.", label: "Glide", value: "glide" },
      { description: "Fresh words glow in the accent colour, then cool.", label: "Glow", value: "glow" },
      { description: "No fades; a caret rides the end of the text.", label: "Typewriter", value: "typewriter" },
    ],
  },
  threadCodeBlockWrap: { description: "Controls whether thread markdown code blocks wrap long lines instead of using horizontal scrolling.", key: "threadCodeBlockWrap", label: "Wrap thread code blocks", type: "boolean" },
  threadCodeDetails: { description: "", key: "threadCodeDetails", label: "Code details", type: "boolean" },
  threadDetailsHidden: {
    description: "Choose what thread rows and subagent tabs show beside each status.",
    key: "threadDetailsHidden", label: "Thread details", type: "threadDetails",
  },
  threadModeDenials: { description: "", key: "threadModeDenials", label: "Mode denials", type: "boolean" },
  threadUnknownToolCalls: { description: "", key: "threadUnknownToolCalls", label: "Unknown tool calls", type: "boolean" },
  editorSpellCheck: { description: "Controls browser spellcheck in the rich markdown editor.", key: "editorSpellCheck", label: "Editor spellcheck", type: "boolean" },
  userName: { description: "", key: "userName", label: "Name", maxLength: USER_NAME_MAX_LENGTH, placeholder: "User", type: "text" },
  theme: {
    description: "", key: "theme", label: "Theme", type: "select",
    options: [
      { description: "Warm paper tones, calm and quiet.", label: "Default", value: "default" },
      { description: "Pink sparkles with soft, playful lettering.", label: "Magical girl mode", value: "magical-girl" },
      { description: "Snowy blues for day and night.", label: "Winter", value: "winter" },
    ],
  },
};
