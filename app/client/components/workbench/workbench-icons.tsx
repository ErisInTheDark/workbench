/*
 * Exports:
 * - IconProps: shared icon size and SVG attributes.
 * - CertificateIcon/MinusIcon: proof-of-work and subtraction glyphs.
 * - LoaderIcon: continuously spinning loader with varied processing motions.
 * - ShellProcessingIcon: shell text with a processing cog.
 * - ShellIcon: shell text within a solid window border.
 * - TerminalIcon: terminal prompt and cursor.
 * - CircleQuestionMarkIcon: question mark in a circle, for help tooltips.
 * - ZapIcon: fast mode outlined lightning glyph.
 * - FlameIcon: agent feedback importance glyph.
 * - StarIcon/StarOffIcon: emphasise and de-emphasise model choices.
 * - BotIcon: composer profile glyph.
 * - BotCreateIcon/BotStopIcon/BotSettleIcon: subagent create, stop and settle glyphs.
 * - CodexIcon/CopilotIcon/OpenCodeIcon/ClaudeIcon/AntigravityIcon/HarnessIcon: harness identity glyphs.
 * - CommandCodeIcon/OpenDesignIcon/SyntheticIcon: brand glyphs of providers reached through OpenCode.
 * - BookIcon/BookBookmarkIcon/BookSearchIcon and dashed variants: Thread Recall activity and empty-result glyphs.
 * - SaveIcon: save glyph with disabled slash.
 * - ResetIcon: counterclockwise reset arrow.
 * - DraftThreadIcon/ComposerDraftIcon/NeedsAttentionThreadIcon/CompletedThreadIcon/ProposedCommitThreadIcon/WorkingThreadIcon/StoppedThreadIcon: lifecycle and draft glyphs.
 * - ImageIcon: attached-image glyph for draft titles.
 * - PaperclipIcon: attached-file glyph for draft counts, file drops and the composer file picker.
 * - MessagesCircleIcon: overlapping speech bubbles for the subagent message board toggle.
 * - DiscardDraftIcon/SettleThreadIcon/RestoreThreadIcon/UnsnoozeThreadIcon/SnoozedThreadIcon: sidebar action glyphs.
 * - BinIcon: discard glyph.
 * - ZoomInIcon: text-size control.
 * - ChevronLeftIcon/BackArrowIcon: left chevron and its mobile back-navigation alias.
 * - ChevronRightIcon/CornerLeftUpIcon: next and up-a-level glyphs.
 * - ReturnUpIcon: jump back up to where something was said.
 * - SidebarCollapseIcon/SidebarExpandIcon: sidebar visibility controls.
 * - PanelCloseIcon: close glyph for dismissable panes and pickers.
 * - HomeIcon/StatsIcon/GearIcon: main navigation glyphs.
 * - ProjectIcon: project section glyph.
 * - BrowserSessionIcon: browser session glyph.
 * - ReloadIcon: runtime reload glyph.
 * - StopIcon/PlayIcon/PauseIcon/ClockIcon/WarningIcon/CircleAlertIcon: execution status and alert glyphs.
 * - PinIcon/FolderClosedIcon/FolderOpenIcon/FolderInputIcon/FolderOutputIcon/FolderPlusIcon/FolderXIcon/LockIcon/UnlockIcon:
 *   folder and ownership glyphs.
 * - ArrowUpFromLineIcon: promoting a forwarded subagent to a thread.
 * - PencilIcon: rename glyph.
 * - KeyRoundIcon/KeyRoundOffIcon: credential glyphs for authenticating and removing a credential.
 * - PennantIcon: claim pennant.
 * - OpenThreadIcon/ArchiveIcon: thread navigation and archive glyphs.
 * - WrapTextIcon/PreviewIcon: code display controls.
 * - CopyIcon/MoreVerticalIcon/CheckIcon: copy, overflow and confirmation glyphs.
 * - LinkIcon/UnlinkIcon: link and detach glyphs.
 * - AsteriskIcon/AsteriskOffIcon/PlusIcon: amend, disabled-amend and fresh-commit choices.
 * - SparkleIcon: creation glyph.
 * - SquareSparkleIcon/SquareDashedXIcon/SquareArrowRightIcon, with FileAddIcon/FileDeleteIcon/FileMoveIcon aliases: file-change glyphs.
 * - FileUpdateIcon: file-change alias.
 * - FlaskConicalIcon: dedicated-test line-count glyph.
 * - SquareArrowRightEnterIcon/SquareArrowRightExitIcon: directional transfer glyphs.
 * - SquareEqualIcon: cache glyph.
 * - SendHorizontalIcon: outlined send glyph.
 * - ListEndIcon: create another thread without following the launched thread.
 * - SquareIcon: outlined square.
 * - PanelLeftCloseIcon/PanelLeftOpenIcon: panel visibility glyphs.
 * - PanelRightIcon/PanelBottomIcon: a panel docked to the right or bottom edge.
 * - PanelRightCloseIcon/PanelRightOpenIcon/PanelBottomCloseIcon/PanelBottomOpenIcon/PanelTopCloseIcon/PanelTopOpenIcon: hide or
 *   show a right, bottom or top panel.
 * - XIcon: geometric close glyph.
 * - SettingsIcon/ChartNoAxesCombinedIcon: settings and chart glyphs.
 * - EyeIcon/EyeOffIcon/SearchIcon: visibility and search glyphs.
 * - FilePlusIcon/ExternalLinkIcon: file creation and external navigation glyphs.
 * - DownloadIcon: downloaded file glyph.
 * - ArrowRightIcon/ArrowUpIcon/ArrowDownIcon/ChevronDownIcon/ChevronUpIcon: directional glyphs.
 * - ArrowDownToLineIcon: jump to the end of a thread.
 * - DatabaseArrowUpIcon: schema migration glyph.
 * - FolderGit2Icon/AppWindowIcon/RefreshCwIcon: project, browser and refresh glyphs.
 * - WallpaperIcon: live vis glyph.
 * - FoldHorizontalIcon/UnfoldHorizontalIcon/MaximizeIcon: vis theatre and fullscreen controls.
 * - ScrollIcon/MessageCircleIcon/OctagonXIcon/TextAlignJustifyIcon: thread moment glyphs (plan, user message, stopped) and the moments list button.
 * - MessageCircleDashedIcon/MessageCircleQuestionMarkIcon/MessageCircleCheckIcon/MessageCircleGitCommitIcon/MessageCircleMoreIcon/MessageCircleXIcon: message glyphs.
 * - SquarePenIcon/CheckCheckIcon/AlarmClockIcon/ZzzIcon: editing and status glyphs.
 * - Trash2Icon/TriangleAlertIcon: miscellaneous base glyphs.
 * - TriangleIcon/DiamondIcon: trend direction and steady glyphs; the diamond also marks modifier-click confirmations.
 * - CompactIcon/ListIcon/QuestionnaireListIcon/EllipsisIcon/FeatherIcon: thread action glyphs.
 * - SlashIcon: compact skill overflow glyph.
 * - Redo2Icon/Grid3x3Icon/WandSparklesIcon: editor redo, grid and format glyphs.
 * - MousePointerIcon/PenToolIcon/CircleIcon/CircleDotIcon/FlipHorizontalIcon/FlipVerticalIcon/PaletteIcon/RulerIcon/SaveAsIcon:
 *   svg editor tools, transforms, overlay toggles and save as.
 * - MoonIcon: user away glyph; CircleIcon doubles as user available.
 * - KeyboardIcon/TextCursorInputIcon/HighlighterIcon: browser step input and highlight glyphs.
 * - MagnetIcon/MagnetOffIcon: point snapping on and off.
 * - BoldIcon/ItalicIcon/CodeIcon/Heading1Icon/Heading2Icon/Heading3Icon/TextQuoteIcon/ListOrderedIcon: markdown toolbar glyphs.
 * - MessageSquareTextIcon/SparklesIcon: markdown comment and suggest-mode glyphs (FeatherIcon is edit mode).
 * - MessageSquareIcon: the composer's message box, beside its questionnaire pages.
 * - TagIcon: markdown mark tag glyph.
 * - GripVerticalIcon: drag handle for reorderable rows.
 * - FileIcon/FileTextIcon/FileCodeIcon/FileImageIcon: file kind glyphs for tabs and explorer rows.
 * - FileImportIcon: something that comes from a file outside Workbench.
 * - DiffIcon: git change markers toggle.
 * - FoldVerticalIcon/UnfoldVerticalIcon/Undo2Icon/FlagIcon, with FoldWorkedRunIcon/UnfoldWorkedRunIcon/ReapplyTitleIcon/TitleCommandIcon aliases: thread workflow glyphs.
 * - FlagFilledIcon: thread goal glyph once a goal is set.
 * - ClipboardListIcon: thread todo glyph.
 * - BugIcon/MegaphoneIcon: failed-update-issue and feedback reference glyphs.
 * - NetworkIcon: a thread's reach into other daemons, and threads networked beyond this app.
 * - CalendarClockIcon: MCP event subscriptions and the events they deliver.
 * - GitArcIcon: select the glyph for a Git arc action.
 * - GitArcProposalIcon: commit proposal with its message summary.
 * - GitArcStackIcon/GitArcUnstackIcon: lucide layers and layers-arrow-up glyphs for sealing and reopening stack layers.
 * - GitArcFoldIcon: user-drawn glyph for a restack folding one proposal into another.
 * - PennantIcon/PennantDashedIcon/PennantOffIcon, aliased by GitArcClaimIcon/GitArcPlanClaimIcon/GitArcUnclaimIcon: solid, dashed and discontinued claim pennants.
 * - GitArcCleanClaimIcon/GitArcDirtyClaimIcon: clean and dirty claim glyphs.
 * - GitArcWaitIcon, with SquareXIcon/GitArcConflictIcon: waiting and conflict glyphs.
 * - GitGraphIcon: sidebar Git section graph glyph.
 * - GitBranchIcon/GitCommitIcon/GitStashIcon: git tab branch, commit and stash glyphs.
 * - PilcrowIcon: diff whitespace toggle.
 * - GitMergeIcon/GitRebaseIcon/GitFastForwardIcon: device sync history modes.
 * - ShieldQuestionIcon/ShieldCheckIcon/ShieldCogCornerIcon/ShieldMinusIcon: tool approval requested, approved, auto-approved and denied glyphs.
 * - ShieldAlertIcon: skip-approvals mode glyph.
 * - WeightIcon: expensive wb shell command glyph.
 * - HourglassIcon: yielding wb shell command and shell wait glyph.
 * - ComputerIcon: daemon project glyph.
 * - ThumbsUpIcon/ThumbsDownIcon/FaceConfusedIcon/BanIcon: questionnaire reactions (with StarIcon and ClockIcon).
 */
import { useId, type ReactElement } from "react";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { GitArcCommandAction } from "../../workbench/thread/command-matchers/git-checkpoints";
import SvgIcon, { type IconProps, type SvgIconMode } from "./SvgIcon";

export function CertificateIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 10H6" /><path d="m20.69 15.479 1.29 4.88a.5.5 0 0 1-.698.591l-1.843-.849a1 1 0 0 0-.879.001l-1.846.85a.5.5 0 0 1-.692-.593l1.29-4.88" /><path d="M22 6.675V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8" /><path d="M6 14h4" /><circle cx="19" cy="13" r="3" /></SvgIcon>;
}

export function MinusIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M5 12h14" /></SvgIcon>;
}

export { default as LoaderIcon } from "./LoaderIcon";
export type { IconProps } from "./SvgIcon";

export function FlaskConicalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2" />
    <path d="M6.453 15h11.094" /><path d="M8.5 2h7" />
  </SvgIcon>;
}

const SHIELD_PATH = "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z";

export function ShieldQuestionIcon(props: IconProps) {
  return <SvgIcon {...props}><path d={SHIELD_PATH} /><path d="M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3" /><path d="M12 17h.01" /></SvgIcon>;
}

export function ShieldCheckIcon(props: IconProps) {
  return <SvgIcon {...props}><path d={SHIELD_PATH} /><path d="m9 12 2 2 4-4" /></SvgIcon>;
}

export function WeightIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <circle cx="12" cy="5" r="3" />
    <path d="M6.5 8a2 2 0 0 0-1.905 1.46L2.1 18.5A2 2 0 0 0 4 21h16a2 2 0 0 0 1.925-2.54L19.4 9.5A2 2 0 0 0 17.48 8Z" />
  </SvgIcon>;
}

export function HourglassIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M5 22h14" /><path d="M5 2h14" />
    <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
    <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
  </SvgIcon>;
}

export function ShieldCogCornerIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11 22c-3.806-1.45-7-3.966-7-9V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1v4" />
    <path d="M14.923 16.547 14 16.164" /><path d="m14.923 18.843-.923.383" />
    <path d="M16.547 14.923 16.164 14" /><path d="m16.547 20.467-.383.924" />
    <path d="m18.843 14.923.383-.923" /><path d="m19.225 21.391-.382-.924" />
    <path d="m20.467 16.547.923-.383" /><path d="m20.467 18.843.923.383" />
    <circle cx="17.695" cy="17.695" r="3" />
  </SvgIcon>;
}

export function ShieldMinusIcon(props: IconProps) {
  return <SvgIcon {...props}><path d={SHIELD_PATH} /><path d="M9 12h6" /></SvgIcon>;
}

export function ShieldAlertIcon(props: IconProps) {
  return <SvgIcon {...props}><path d={SHIELD_PATH} /><path d="M12 8v4" /><path d="M12 16h.01" /></SvgIcon>;
}

export function ComputerIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 18h6" /><path d="M6 18h.01" /><path d="M8 6h1" />
    <rect x="2" y="14" width="20" height="8" rx="2" /><rect x="4" y="2" width="16" height="12" rx="2" />
  </SvgIcon>;
}

export function GitGraphIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <circle cx="5" cy="6" r="3" /><path d="M5 9v6" /><circle cx="5" cy="18" r="3" />
    <path d="M12 3v18" /><circle cx="19" cy="6" r="3" /><path d="M16 15.7A9 9 0 0 0 19 9" />
  </SvgIcon>;
}

export function GitBranchIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <line x1="6" x2="6" y1="3" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" />
  </SvgIcon>;
}

export function GitCommitIcon(props: IconProps) {
  return <SvgIcon {...props}><circle cx="12" cy="12" r="3" /><line x1="3" x2="9" y1="12" y2="12" /><line x1="15" x2="21" y1="12" y2="12" /></SvgIcon>;
}

export function GitStashIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect width="20" height="5" x="2" y="3" rx="1" /><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" /><path d="M10 12h4" />
  </SvgIcon>;
}

export function PilcrowIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M13 4v16" /><path d="M17 4v16" /><path d="M19 4H9.5a4.5 4.5 0 0 0 0 9H13" /></SvgIcon>;
}

export function GitMergeIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><path d="M6 21V9a9 9 0 0 0 9 9" />
  </SvgIcon>;
}

export function GitRebaseIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m16 9.5-3.452 6.347A4 4 0 019.017 18H6.024l3-3" />
    <path d="M18 9v11.997" /><path d="M6 9v3.5" /><path d="m9 21-3-3" />
    <circle cx="18" cy="6" r="3" /><circle cx="6" cy="6" r="3" />
  </SvgIcon>;
}

export function GitFastForwardIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M14.961 20a4 4 0 01-2.943-1.334L9 16" />
    <path d="M18 16v1a3 3 0 01-3 3" />
    <path d="M6 18v3" />
    <path d="M9 9 6 6" />
    <path d="M9.007 3 6 6h7.973A4 4 0 0118 10" />
    <circle cx="18" cy="13" r="3" />
    <circle cx="6" cy="15" r="3" />
  </SvgIcon>;
}

export function ShellProcessingIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4" />
    <path d="M6 8h8" /><path d="M6 12h4" />
    <g transform="translate(0 11)">
      <path d="m14.305 7.53.923-.382" /><path d="m15.228 4.852-.923-.383" />
      <path d="m16.852 3.228-.383-.924" /><path d="m16.852 8.772-.383.923" />
      <path d="m19.148 3.228.383-.924" /><path d="m19.53 9.696-.382-.924" />
      <path d="m20.772 4.852.924-.383" /><path d="m20.772 7.148.924.383" />
      <circle cx="18" cy="6" r="3" />
    </g>
  </SvgIcon>;
}

export function ShellIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect width="20" height="16" x="2" y="4" rx="2" />
    <path d="M6 8h8" /><path d="M6 12h4" />
  </SvgIcon>;
}

export function TerminalIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 19h8" /><path d="m4 17 6-6-6-6" /></SvgIcon>;
}

export function CircleQuestionMarkIcon(props: IconProps) {
  return <SvgIcon {...props}><circle cx="12" cy="12" r="10" /><path d="M9 9.5a3 2.5 0 0 1 6 0c0 2-2 2-3 3.5" /><path d="M12 17h.01" /></SvgIcon>;
}

function BrandIcon({ size = 16, ...props }: IconProps) {
  return <svg {...props} aria-hidden="true" height={size} width={size} xmlns="http://www.w3.org/2000/svg" />;
}

type DashedBookDetail = "bookmark" | "search" | null;

function DashedBookIcon({ detail, ...props }: IconProps & { detail: DashedBookDetail }) {
  return (
    <SvgIcon {...props}>
      {detail === "search" ? (
        <path d="M12 22H6.5a1 1 0 0 1 0-5h4.501" />
      ) : (
        <>
          <path d="M12 17h1.5" />
          <path d="M12 22h1.5" />
          <path d="M17.5 22H19a1 1 0 0 0 1-1" />
          <path d="M20 14v3h-2.5" />
          <path d="M8 22H6.5a1 1 0 0 1 0-5H8" />
        </>
      )}
      <path d="M12 2h1.5" />
      <path d="M17.5 2H19a1 1 0 0 1 1 1v1.5" />
      <path d={detail === "search" ? "M20 8.5V11" : "M20 8.5V10"} />
      <path d="M4 10V8.5" />
      <path d="M4 19.5V14" />
      <path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H8" />
      {detail === "bookmark" ? <path d="M10 2v7.751a.25.25 0 0 0 .407.195l2.28-1.834a.5.5 0 0 1 .627 0l2.28 1.834A.25.25 0 0 0 16 9.751V2" /> : null}
      {detail === "search" ? <><path d="m22 22-1.879-1.878" /><circle cx="18" cy="18" r="3" /></> : null}
    </SvgIcon>
  );
}

export function BookIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" /></SvgIcon>;
}

export function BookBookmarkIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M10 2v7.751a.25.25 0 0 0 .407.195l2.28-1.834a.5.5 0 0 1 .627 0l2.28 1.834A.25.25 0 0 0 16 9.751V2" /><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" /></SvgIcon>;
}

export function BookSearchIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 22H6.5a1 1 0 0 1 0-5h4.501" /><path d="m22 22-1.879-1.878" /><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v8" /><circle cx="18" cy="18" r="3" /></SvgIcon>;
}

export function BookDashedIcon(props: IconProps) {
  return <DashedBookIcon {...props} detail={null} />;
}

export function BookBookmarkDashedIcon(props: IconProps) {
  return <DashedBookIcon {...props} detail="bookmark" />;
}

export function BookSearchDashedIcon(props: IconProps) {
  return <DashedBookIcon {...props} detail="search" />;
}

export function BotIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 8V4H8" /><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" />
    <path d="M15 13v2" /><path d="M9 13v2" />
  </SvgIcon>;
}
export function BotCreateIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 8V4H8" /><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" />
    <line x1="9" y1="14" x2="15" y2="14" /><line x1="12" y1="16" x2="12" y2="12" />
  </SvgIcon>;
}
export function BotStopIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 8V4H8" /><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" />
    <line x1="9" y1="12" x2="15" y2="16" /><line x1="9" y1="16" x2="15" y2="12" />
  </SvgIcon>;
}
export function BotSettleIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 8V4H8" /><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" />
    <line x1="9" y1="14" x2="11" y2="16" /><line x1="11" y1="16" x2="15" y2="12" />
  </SvgIcon>;
}

export function StarIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z" />
  </SvgIcon>;
}

export function StarOffIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m10.344 4.688 1.181-2.393a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.237 3.152" />
    <path d="m17.945 17.945.43 2.505a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a8 8 0 0 0 .4-.099" />
    <path d="m2 2 20 20" />
  </SvgIcon>;
}

export function ZapIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z" />
  </SvgIcon>;
}

export function SquareArrowRightEnterIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="m10 16 4-4-4-4" /><path d="M3 12h11" /><path d="M3 8V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3" />
    </SvgIcon>
  );
}

export function SquareEqualIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" /><path d="M7 10h10" /><path d="M7 14h10" />
    </SvgIcon>
  );
}

export function SquareArrowRightExitIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M10 12h11" /><path d="m17 16 4-4-4-4" /><path d="M21 6.344V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-1.344" />
    </SvgIcon>
  );
}

export function CodexIcon(props: IconProps) {
  return (
    <BrandIcon
      {...props}
      fill="none"
      viewBox="180.5 180.5 354.67 354.67"
    >
      <path d="M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z" fill="currentColor" />
    </BrandIcon>
  );
}

export function CopilotIcon(props: IconProps) {
  return (
    <BrandIcon
      {...props}
      fill="currentColor"
      fillRule="evenodd"
      viewBox="0 0 24 24"
    >
      <path d="M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z" />
    </BrandIcon>
  );
}

export function OpenCodeIcon(props: IconProps) {
  return (
    <BrandIcon
      {...props}
      fill="currentColor"
      fillRule="evenodd"
      viewBox="0 0 240 300"
    >
      <path d="M240 300H0V0H240V300Z M180 60H60V240H180V60Z" />
      <path d="M180 240H60V120H180V240Z" fillOpacity="0.35" />
    </BrandIcon>
  );
}

export function CommandCodeIcon(props: IconProps) {
  return (
    <BrandIcon {...props} fill="currentColor" viewBox="0 0 700 700">
      <g transform="translate(0 700) scale(0.1 -0.1)">
        <path d="M2305 6994c-371-13-682-39-893-74-598-103-963-350-1172-795-126-267-186-576-222-1130-19-287-18-2669 0-2950 53-794 172-1175 464-1481 286-298 672-437 1367-489 616-47 2694-46 3267 0 685 56 1056 186 1339 470 289 289 424 685 475 1395 22 310 32 1055 27 1915-6 868-13 1102-42 1417-55 589-188 950-448 1216-305 311-678 435-1487 493-141 10-2428 21-2675 13zm33-1350c322-66 580-324 646-646 12-57 16-136 16-303l0-225 474 0 474 0 5 243c4 201 8 255 25 318 67 248 222 437 447 545 138 67 195 79 370 79 143-1 154-2 245-33 279-96 476-307 552-587 29-111 29-297-1-410-69-261-263-478-511-572-113-43-194-53-431-53l-219 0 0-474 0-474 238-5c253-5 310-14 432-64 243-99 438-327 495-576 47-209 17-419-88-607-57-102-205-250-307-307-433-242-960-71-1169 379-63 134-74 200-79 466l-4 232-474 0-474 0 0-219c0-149-5-243-14-294-60-312-299-565-611-649-112-30-298-30-410 0-519 139-776 708-534 1185 106 210 301 365 538 429 63 17 117 21 319 25l242 5 0 474 0 474-225 0c-252 0-329 11-452 62-485 201-664 796-372 1232 116 174 310 306 514 349 93 20 248 21 343 1z" />
        <path d="M2080 5174c-187-50-302-241-256-425 31-119 118-216 231-256 42-15 84-18 260-18l210 0 0 210c0 176-3 218-18 260-39 111-136 200-252 230-72 18-103 18-175-1z" />
        <path d="M4705 5176c-75-19-125-49-178-105-86-92-91-112-95-373l-3-228 185 0c264 0 337 20 429 119 74 79 92 127 92 241 0 83-3 102-27 150-74 150-249 236-403 196z" />
        <path d="M3000 3525l0-475 475 0 475 0 0 475 0 475-475 0-475 0 0-475z" />
        <path d="M2051 2550c-59-22-68-27-129-84-178-167-127-463 98-574 48-24 67-27 150-27 114 0 162 18 241 92 99 92 119 165 119 428l0 185-212 0c-184-1-220-3-267-20z" />
        <path d="M4432 2348l3-224 33-66c38-77 92-130 171-167 48-22 70-26 146-26 82 0 97 3 157 33 77 38 130 92 167 171 22 47 26 70 26 146 0 76-4 99-26 146-37 79-90 133-167 171l-66 33-224 3-223 3 3-223z" />
      </g>
    </BrandIcon>
  );
}

export function OpenDesignIcon(props: IconProps) {
  return (
    <BrandIcon {...props} fill="currentColor" viewBox="0 0 291 291">
      <path fillRule="evenodd" clipRule="evenodd" d="M145.5 0C225.857 0 291 65.1426 291 145.5C291 225.857 225.857 291 145.5 291H19.3581C8.64385 291 0.000681982 282.358 0.000616442 271.644C0.000417939 239.193 1.50624e-09 174.523 0 145.5C0 65.1426 65.1426 5.2069e-06 145.5 0ZM145.501 29.1004C81.2147 29.1004 29.1004 81.2147 29.1004 145.501C29.1005 209.786 81.2147 261.9 145.501 261.9C209.786 261.9 261.9 209.786 261.9 145.501C261.9 81.2147 209.786 29.1004 145.501 29.1004Z" />
      <path d="M137.934 215.04L94.3119 100.247C92.9002 96.5317 96.5286 92.8895 100.219 94.3172L215.067 138.749C219.793 140.578 218.491 147.633 213.427 147.633H146.769V213.4C146.769 218.499 139.744 219.804 137.934 215.04Z" />
    </BrandIcon>
  );
}

/** Eight petals around a gear; the gear masks the petals it covers, so it reads on any background. */
export function SyntheticIcon(props: IconProps) {
  const gearMask = `synthetic-gear-${useId().replace(/[^\w-]/gu, "")}`;
  const gear = "M25.5607 19.3789L27.4618 19.3457C27.5492 19.3442 27.6286 19.3884 27.6747 19.4583L27.7093 19.5368L28.045 20.9198C28.1559 21.3761 28.4798 21.7513 28.9152 21.9272C29.3419 22.0994 29.8251 22.0595 30.2183 21.8205L31.3036 21.1608C31.3771 21.116 31.4662 21.1134 31.5407 21.1488L31.6099 21.1965L32.9965 22.5729C33.0577 22.6336 33.0825 22.7203 33.0659 22.8012L33.035 22.8799L32.4788 23.8048C32.2386 24.2041 32.1867 24.6853 32.3299 25.122L32.4034 25.3063C32.5966 25.715 32.9524 26.0199 33.3793 26.1498L33.5666 26.1943L34.4238 26.3454C34.5414 26.3663 34.628 26.4675 34.6302 26.587L34.6642 28.532C34.6662 28.6469 34.5891 28.7489 34.478 28.7784L33.3785 29.0711C32.9508 29.1849 32.5956 29.4757 32.399 29.8657L32.3249 30.0389C32.1648 30.4848 32.2187 30.9794 32.4714 31.3803L33.0028 32.2237C33.0497 32.2981 33.0532 32.3898 33.0168 32.4656L32.9672 32.5349L31.5394 33.9438C31.4825 33.9998 31.4038 34.0241 31.3277 34.0129L31.2531 33.9898L30.2136 33.4737C29.8594 33.298 29.4528 33.2687 29.0801 33.387L28.9219 33.4464C28.5639 33.6057 28.2838 33.8968 28.1361 34.2552L28.0812 34.4124L27.7617 35.5207C27.7312 35.6261 27.6352 35.6996 27.5255 35.7016L25.5874 35.7354C25.4685 35.7375 25.3646 35.6555 25.3388 35.5396L25.0832 34.3808L25.0342 34.2068C24.9146 33.8684 24.6748 33.5849 24.361 33.4108L24.1976 33.3335L24.0433 33.2806C23.7308 33.1931 23.3978 33.2118 23.0968 33.3332L22.9495 33.4022L21.7729 34.0361C21.6979 34.0764 21.6097 34.0746 21.5375 34.0363L21.4722 33.9867L20.1375 32.5586C20.0776 32.4944 20.0574 32.4054 20.0787 32.3242L20.1135 32.2474L20.7373 31.3321C20.9834 30.9707 21.049 30.5199 20.923 30.108L20.8575 29.9343L20.7817 29.7901C20.6149 29.5119 20.3581 29.2988 20.0542 29.1855L19.8981 29.1365L18.4973 28.7898C18.3875 28.7625 18.3097 28.6649 18.3075 28.5518L18.275 26.6888C18.2733 26.5838 18.3372 26.4906 18.4321 26.4527L18.4738 26.4402L19.6961 26.1854C20.1451 26.0918 20.5232 25.7997 20.7294 25.3977L20.8074 25.2186C20.9466 24.8306 20.9208 24.4049 20.7399 24.0399L20.6523 23.8881L20.0481 22.9571C19.9825 22.8563 19.9975 22.723 20.0845 22.64L21.5852 21.2083C21.6715 21.126 21.8046 21.1157 21.9022 21.1843L22.718 21.758C23.1295 22.0472 23.659 22.111 24.1274 21.9278C24.5375 21.7673 24.8531 21.4365 24.9966 21.0267L25.0481 20.8461L25.3209 19.5765C25.3453 19.4629 25.4445 19.3809 25.5607 19.3789Z";
  return (
    <BrandIcon {...props} fill="none" stroke="currentColor" viewBox="0.5 0.5 53 53">
      <defs>
        <mask id={gearMask} maskUnits="userSpaceOnUse">
          <rect fill="white" height="54" width="54" />
          <path d={gear} fill="black" stroke="black" strokeWidth="3.5" />
        </mask>
      </defs>
      <g mask={`url(#${gearMask})`} strokeWidth="3">
        <path d="M27.8517 26.3314C27.8439 26.1451 27.8371 25.9303 27.8337 25.692C27.8203 24.7571 27.8545 23.4581 28.0457 22.0052C28.4322 19.0688 29.4394 15.6521 31.8222 13.2693C34.205 10.8867 37.6212 9.87992 40.5575 9.49344C42.0107 9.30219 43.3101 9.26734 44.245 9.28076C44.4829 9.28417 44.6968 9.29231 44.883 9.30009C44.8908 9.48595 44.8975 9.69933 44.901 9.93676C44.9144 10.8716 44.8795 12.171 44.6883 13.6242C44.3018 16.5605 43.2958 19.9773 40.9131 22.3602C38.5303 24.743 35.1129 25.7495 32.1765 26.136C30.7234 26.3272 29.4246 26.3614 28.4897 26.348C28.2518 26.3446 28.0378 26.3392 27.8517 26.3314Z" />
        <path d="M27.8916 27.1592C28.0179 27.0219 28.165 26.8653 28.3311 26.6943C28.9826 26.0238 29.9253 25.1295 31.0879 24.2373C33.4375 22.4342 36.5658 20.7305 39.9355 20.7305C43.3051 20.7306 46.4327 22.4343 48.7822 24.2373C49.945 25.1296 50.8885 26.0238 51.54 26.6943C51.7059 26.865 51.8514 27.022 51.9775 27.1592C51.8516 27.2961 51.7055 27.4518 51.54 27.6221C50.8885 28.2926 49.945 29.1868 48.7822 30.0791C46.4327 31.8821 43.3052 33.5868 39.9355 33.5869C36.5657 33.5869 33.4375 31.8822 31.0879 30.0791C29.9252 29.1868 28.9826 28.2926 28.3311 27.6221C28.1652 27.4514 28.0177 27.2963 27.8916 27.1592Z" />
        <path d="M27.4459 27.6915C27.6323 27.6837 27.8471 27.677 28.0854 27.6736C29.0202 27.6602 30.3192 27.6943 31.7721 27.8856C34.7085 28.272 38.1253 29.2793 40.5081 31.6621C42.8906 34.0448 43.8974 37.4611 44.2839 40.3973C44.4752 41.8505 44.51 43.1499 44.4966 44.0848C44.4932 44.3228 44.485 44.5367 44.4773 44.7229C44.2914 44.7306 44.078 44.7374 43.8406 44.7408C42.9057 44.7542 41.6063 44.7194 40.1531 44.5281C37.2168 44.1417 33.8 43.1356 31.4172 40.753C29.0343 38.3701 28.0278 34.9528 27.6413 32.0163C27.4501 30.5633 27.4159 29.2644 27.4294 28.3296C27.4328 28.0916 27.4381 27.8777 27.4459 27.6915Z" />
        <path d="M26.916 28.1289C27.0533 28.2552 27.2099 28.4023 27.3809 28.5684C28.0514 29.2199 28.9457 30.1626 29.8379 31.3252C31.641 33.6748 33.3447 36.8031 33.3447 40.1728C33.3446 43.5424 31.6409 46.67 29.8379 49.0195C28.9456 50.1823 28.0514 51.1258 27.3809 51.7773C27.2102 51.9432 27.0532 52.0887 26.916 52.2148C26.7791 52.0889 26.6234 51.9428 26.4531 51.7773C25.7826 51.1258 24.8884 50.1823 23.9961 49.0195C22.1931 46.67 20.4884 43.5426 20.4883 40.1728C20.4883 36.803 22.193 33.6748 23.9961 31.3252C24.8884 30.1625 25.7826 29.2199 26.4531 28.5684C26.6238 28.4025 26.7789 28.255 26.916 28.1289Z" />
        <path d="M26.2147 27.691C26.2225 27.8774 26.2293 28.0922 26.2327 28.3305C26.2461 29.2653 26.2119 30.5643 26.0207 32.0172C25.6342 34.9536 24.627 38.3704 22.2442 40.7532C19.8614 43.1357 16.4452 44.1425 13.5089 44.529C12.0557 44.7203 10.7563 44.7551 9.82145 44.7417C9.58349 44.7383 9.36957 44.7301 9.1834 44.7224C9.17564 44.5365 9.16886 44.3231 9.16545 44.0857C9.15203 43.1508 9.18689 41.8514 9.37813 40.3982C9.76458 37.4619 10.7706 34.0451 13.1533 31.6623C15.5361 29.2795 18.9535 28.2729 21.8899 27.8865C23.343 27.6952 24.6419 27.6611 25.5767 27.6745C25.8146 27.6779 26.0286 27.6833 26.2147 27.691Z" />
        <path d="M25.7021 27.1602C25.5759 27.2974 25.4288 27.4541 25.2627 27.625C24.6111 28.2955 23.6684 29.1899 22.5059 30.082C20.1562 31.8851 17.028 33.5889 13.6582 33.5889C10.2886 33.5887 7.16105 31.885 4.81153 30.082C3.64873 29.1897 2.70529 28.2955 2.05372 27.625C1.88786 27.4543 1.74236 27.2973 1.61622 27.1602C1.74215 27.0232 1.88824 26.8676 2.05372 26.6973C2.70527 26.0267 3.64874 25.1326 4.81153 24.2402C7.16108 22.4372 10.2885 20.7326 13.6582 20.7324C17.0281 20.7324 20.1562 22.4371 22.5059 24.2402C23.6686 25.1325 24.6112 26.0268 25.2627 26.6973C25.4285 26.8679 25.576 27.023 25.7021 27.1602Z" />
        <path d="M25.7338 25.9813C25.5474 25.9891 25.3326 25.9959 25.0943 25.9993C24.1595 26.0127 22.8605 25.9785 21.4076 25.7873C18.4712 25.4008 15.0544 24.3936 12.6716 22.0108C10.2891 19.628 9.28226 16.2118 8.89579 13.2755C8.70453 11.8223 8.66969 10.5229 8.6831 9.58806C8.68652 9.35009 8.69466 9.13618 8.70244 8.95C8.8883 8.94224 9.10168 8.93546 9.33911 8.93205C10.274 8.91863 11.5734 8.95349 13.0266 9.14473C15.9629 9.53118 19.3797 10.5372 21.7625 12.9199C24.1454 15.3027 25.1519 18.7201 25.5383 21.6565C25.7296 23.1096 25.7638 24.4085 25.7503 25.3433C25.7469 25.5812 25.7415 25.7952 25.7338 25.9813Z" />
        <path d="M26.9121 25.7031C26.7748 25.5769 26.6182 25.4298 26.4473 25.2637C25.7768 24.6121 24.8824 23.6694 23.9902 22.5068C22.1872 20.1572 20.4834 17.029 20.4834 13.6592C20.4835 10.2896 22.1873 7.16203 23.9902 4.8125C24.8826 3.6497 25.7767 2.70627 26.4473 2.05469C26.618 1.88883 26.775 1.74333 26.9121 1.61719C27.049 1.74312 27.2047 1.88921 27.375 2.05469C28.0455 2.70624 28.9397 3.64971 29.832 4.8125C31.6351 7.16206 33.3397 10.2895 33.3398 13.6592C33.3398 17.029 31.6351 20.1572 29.832 22.5068C28.9398 23.6695 28.0455 24.6121 27.375 25.2637C27.2043 25.4295 27.0492 25.577 26.9121 25.7031Z" />
      </g>
      <path d={gear} strokeWidth="2.25" />
      <circle cx="26.4669" cy="27.5406" r="2.53895" strokeWidth="2.25" />
    </BrandIcon>
  );
}

export function ClaudeIcon(props: IconProps) {
  return (
    <BrandIcon {...props} fill="none" viewBox="0 0 94 94">
      <path d="M18.7657 62.4437L37.1822 52.1167L37.4857 51.2122L37.1822 50.7085H36.2715L33.1852 50.5208L22.6615 50.2391L13.5545 49.8636L4.70044 49.3942L2.47428 48.9248L0.399902 46.1553L0.602281 44.794L2.47428 43.5266L5.15579 43.7613L11.0754 44.1837L19.98 44.794L26.4055 45.1695L35.9679 46.1553H37.4857L37.6881 45.545L37.1822 45.1695L36.7774 44.794L27.5692 38.5508L17.6021 31.9791L12.3908 28.1769L9.60812 26.2524L8.19147 24.4686L7.58433 20.5256L10.1141 17.7091L13.5545 17.9438L14.4146 18.1785L17.9056 20.8542L25.343 26.6279L35.0572 33.7629L36.4739 34.9364L37.0443 34.5514L37.1316 34.2792L36.4739 33.1996L31.212 23.6706L25.596 13.9539L23.0663 9.91695L22.4086 7.52296C22.1538 6.51831 22.0038 5.68714 22.0038 4.65957L24.8877 0.716544L26.5067 0.200195L30.4025 0.716544L32.0215 2.12477L34.4501 7.66379L38.3458 16.3478L44.4172 28.1769L46.188 31.6975L47.1493 34.9364L47.5035 35.9222H48.1106V35.3589L48.6166 28.6933L49.5273 20.5256L50.438 10.0108L50.7415 7.05356L52.2088 3.48605L55.1433 1.56148L57.42 2.64112L59.292 5.31674L59.039 7.05356L57.926 14.2824L55.7504 25.5952L54.3337 33.1996H55.1433L56.1046 32.2138L59.9497 27.1442L66.3752 19.0704L69.2085 15.8784L72.5478 12.3579L74.6728 10.668H78.7203L81.6548 15.0804L80.3394 19.6337L76.1906 24.8911L72.7502 29.3504L67.8172 35.9595L64.7562 41.2734L65.0307 41.7118L65.7681 41.6489L76.8989 39.255L82.9197 38.1753L90.1041 36.9549L93.3422 38.457L93.6963 40.006L92.4315 43.151L84.7411 45.0287L75.7353 46.8594L62.3244 50.0164L62.1759 50.1358L62.3512 50.3958L68.399 50.9432L70.9794 51.084H77.3037L89.0922 51.9759L92.1785 53.9944L93.9999 56.4822L93.6963 58.4068L88.9404 60.8008L82.5655 59.2987L67.6401 55.7312L62.5301 54.4638H61.8217V54.8862L66.0717 59.064L73.9139 66.1051L83.6786 75.2116L84.1845 77.4648L82.9197 79.2485L81.6042 79.0608L73.0032 72.5829L69.6639 69.6726L62.1759 63.3356H61.67V63.9928L63.3902 66.5276L72.5478 80.2812L73.0032 84.5059L72.3454 85.8672L69.9675 86.7121L67.3871 86.2427L61.9735 78.6852L56.4587 70.2359L52.0064 62.6315L51.4687 62.971L48.8189 91.2654L47.6047 92.7206L44.7714 93.8002L42.3934 92.0164L41.1286 89.1061L42.3934 83.3324L43.9113 75.8219L45.1255 69.8604L46.2386 62.4437L46.9184 59.9661L46.8583 59.8003L46.3153 59.8916L40.7238 67.5603L32.2239 79.0608L25.4948 86.2427L23.8758 86.8999L21.0931 85.4447L21.3461 82.863L22.9145 80.5629L32.2239 68.7338L37.8399 61.3641L41.4594 57.1337L41.4242 56.5218L41.2244 56.5048L16.489 72.6299L12.0873 73.1932L10.1647 71.4094L10.4176 68.4991L11.3283 67.5603L18.7657 62.4437Z" fill="#D97757" />
    </BrandIcon>
  );
}

const ANTIGRAVITY_ARCH = "M175.277 181.636C185.19 189.071 200.06 184.115 186.429 170.484C145.536 130.83 154.211 21.7824 103.404 21.7824C52.598 21.7824 61.2723 130.83 20.3794 170.484C5.50927 185.354 21.6186 189.071 31.532 181.636C69.9465 155.614 67.4682 109.764 103.404 109.764C139.341 109.764 136.862 155.614 175.277 181.636Z";

/** Blurred colour blobs the arch masks, each with its blur and the filter region that keeps the blur unclipped. */
const ANTIGRAVITY_BLOBS: ReadonlyArray<{ shape: ReactElement; blur: number; region: [number, number, number, number] }> = [
  { shape: <ellipse cx="48.4073" cy="56.9522" rx="48.4073" ry="56.9522" transform="matrix(-0.112784 0.99362 -0.99362 -0.112781 125.451 -50.4012)" fill="#FFE432" />, blur: 8.10535, region: [-9.66333, -73.4677, 146.133, 129.483] },
  { shape: <ellipse cx="189.699" cy="57.2113" rx="62.6685" ry="64.0462" transform="rotate(76.9243 189.699 57.2113)" fill="#FC413D" />, blur: 39.1851, region: [47.3387, -83.9129, 284.721, 282.248] },
  { shape: <ellipse cx="3.91232" cy="71.109" rx="65.4966" ry="84.8483" transform="rotate(74.1257 3.91232 71.109)" fill="#00B95C" />, blur: 33.3112, region: [-146.284, -62.6694, 300.391, 267.557] },
  { shape: <ellipse cx="3.91232" cy="71.109" rx="65.4966" ry="84.8483" transform="rotate(74.1257 3.91232 71.109)" fill="#00B95C" />, blur: 33.3112, region: [-146.284, -62.6694, 300.391, 267.557] },
  { shape: <ellipse cx="8.56518" cy="73.714" rx="64.1966" ry="70.6746" transform="rotate(45.6065 8.56518 73.714)" fill="#00B95C" />, blur: 33.3112, region: [-125.64, -60.3535, 268.41, 268.135] },
  { shape: <ellipse cx="145.653" cy="205.274" rx="61.6425" ry="59.3594" transform="rotate(76.9243 145.653 205.274)" fill="#3186FF" />, blur: 31.6554, region: [22.8499, 80.4218, 245.606, 249.703] },
  { shape: <ellipse cx="71.3047" cy="75.2095" rx="71.3047" ry="75.2095" transform="matrix(-0.409539 0.912293 -0.912294 -0.409537 199.817 -49.6213)" fill="#FBBC04" />, blur: 28.6888, region: [-29.9644, -144.74, 263.932, 258.738] },
  { shape: <path d="M-9.81393 300.598C-48.8579 285.271 17.8672 159.164 34.4594 116.899C51.0516 74.6342 96.1536 52.7971 135.198 68.1246C174.242 83.4522 220.519 167.874 203.927 210.139C187.335 252.404 29.23 315.926 -9.81393 300.598Z" fill="#3186FF" />, blur: 25.6203, region: [-73.1258, 11.985, 331.76, 342.19] },
  { shape: <path d="M226.758 143.638C216.305 155.838 189.027 149.617 165.831 129.743C142.634 109.868 132.304 83.867 142.757 71.667C153.209 59.4669 180.487 65.6881 203.684 85.5624C226.88 105.437 237.211 131.438 226.758 143.638Z" fill="#749BFF" />, blur: 22.9254, region: [92.8269, 19.5709, 183.861, 176.163] },
  { shape: <ellipse cx="181.461" cy="33.1492" rx="93.9817" ry="58.4218" transform="rotate(34.0763 181.461 33.1492)" fill="#FC413D" />, blur: 19.3633, region: [58.2661, -77.0932, 246.39, 220.485] },
  { shape: <ellipse cx="34.6362" cy="45.4552" rx="50.3612" ry="29.2875" transform="rotate(112.516 34.6362 45.4552)" fill="#FFEE48" />, blur: 23.9654, region: [-46.5224, -50.3416, 162.317, 191.594] },
];

/** Google's full-colour Antigravity mark: blurred colour blobs seen through the arch. */
export function AntigravityIcon(props: IconProps) {
  const id = `antigravity-${useId().replace(/[^\w-]/gu, "")}`;
  return (
    <BrandIcon {...props} fill="none" viewBox="0 0 207 207">
      <defs>
        <mask id={`${id}-arch`} maskUnits="userSpaceOnUse" x="14" y="21" width="178" height="165" style={{ maskType: "alpha" }}>
          <path d={ANTIGRAVITY_ARCH} fill="white" />
        </mask>
        {ANTIGRAVITY_BLOBS.map(({ blur, region: [x, y, width, height] }, index) => (
          <filter key={index} id={`${id}-blur-${index}`} x={x} y={y} width={width} height={height} filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feGaussianBlur stdDeviation={blur} />
          </filter>
        ))}
      </defs>
      <path d={ANTIGRAVITY_ARCH} fill="white" />
      <g mask={`url(#${id}-arch)`}>
        {ANTIGRAVITY_BLOBS.map(({ shape }, index) => <g key={index} filter={`url(#${id}-blur-${index})`}>{shape}</g>)}
      </g>
    </BrandIcon>
  );
}

export function FlameIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4" />
  </SvgIcon>;
}

export function HarnessIcon({ harness, ...props }: IconProps & { harness: WorkbenchHarness }) {
  if (harness === "copilot") {
    return <CopilotIcon {...props} />;
  }

  if (harness === "opencode") {
    return <OpenCodeIcon {...props} />;
  }

  if (harness === "claude") {
    return <ClaudeIcon {...props} />;
  }

  if (harness === "antigravity") {
    return <AntigravityIcon {...props} />;
  }

  return harness === "codex" ? <CodexIcon {...props} /> : <BotIcon {...props} />;
}

export function SaveIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <g className="save-icon-main">
        <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
        <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
        <path d="M7 3v4a1 1 0 0 0 1 1h7" />
      </g>
      <path className="save-icon-slash opacity-0 transition-opacity" d="M3 21 21 3" />
    </SvgIcon>
  );
}

export function ResetIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /></SvgIcon>;
}

export function Trash2Icon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M10 11v6" /><path d="M14 11v6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </SvgIcon>
  );
}

export function ZoomInIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="11" cy="11" r="8" /><line x1="21" x2="16.65" y1="21" y2="16.65" /><line x1="11" x2="11" y1="8" y2="14" /><line x1="8" x2="14" y1="11" y2="11" />
    </SvgIcon>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m15 18-6-6 6-6" /></SvgIcon>;
}

export function ChevronRightIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m9 18 6-6-6-6" /></SvgIcon>;
}

export function CornerLeftUpIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M14 9 9 4 4 9" /><path d="M20 20h-7a4 4 0 0 1-4-4V4" /></SvgIcon>;
}

export function ReturnUpIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M13.5 16 L13.5 4" /><path d="M13.5 4 L18.5 9" /><path d="M13.5 4 L8.5 9" /><path d="M5.5 20 L9.5 20" />
      <path d="M9.5 20 A4 4 0 0 0 13.5 16" />
    </SvgIcon>
  );
}

export function PanelLeftCloseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" /><path d="m16 15-3-3 3-3" />
    </SvgIcon>
  );
}

export function PanelLeftOpenIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M9 3v18" />
      <path d="m14 9 3 3-3 3" />
    </SvgIcon>
  );
}

export function PanelRightIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M15 3v18" />
    </SvgIcon>
  );
}

/** Lucide square-text: a diff's unified layout, one column of lines. */
export function SquareTextIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M7 8h8" />
      <path d="M7 12h10" />
      <path d="M7 16h6" />
    </SvgIcon>
  );
}

/** Lucide square-axis-vertical: a diff's split layout, two sides meeting in the middle. */
export function SquareAxisVerticalIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M12 2v20" />
      <path d="M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3" />
      <path d="M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3" />
    </SvgIcon>
  );
}

/** Lucide layers-2: one drawing laid over another. */
export function Layers2Icon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M13 13.74a2 2 0 0 1-2 0L2.5 8.87a1 1 0 0 1 0-1.74L11 2.26a2 2 0 0 1 2 0l8.5 4.87a1 1 0 0 1 0 1.74z" />
      <path d="m20 14.285 1.5.845a1 1 0 0 1 0 1.74L13 21.74a2 2 0 0 1-2 0l-8.5-4.87a1 1 0 0 1 0-1.74l1.5-.845" />
    </SvgIcon>
  );
}

/** Lucide columns-2: two things side by side. */
export function Columns2Icon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M12 3v18" />
    </SvgIcon>
  );
}

export function PanelBottomIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M3 15h18" />
    </SvgIcon>
  );
}

export function PanelRightCloseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M15 3v18" />
      <path d="m8 9 3 3-3 3" />
    </SvgIcon>
  );
}

export function PanelRightOpenIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M15 3v18" />
      <path d="m10 15-3-3 3-3" />
    </SvgIcon>
  );
}

export function PanelBottomCloseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M3 15h18" />
      <path d="m15 8-3 3-3-3" />
    </SvgIcon>
  );
}

export function PanelTopCloseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M3 9h18" />
      <path d="m9 16 3-3 3 3" />
    </SvgIcon>
  );
}

export function PanelTopOpenIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M3 9h18" />
      <path d="m15 14-3 3-3-3" />
    </SvgIcon>
  );
}

export function PanelBottomOpenIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M3 15h18" />
      <path d="m9 10 3-3 3 3" />
    </SvgIcon>
  );
}

export function ImageIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
  </SvgIcon>;
}

export function PaperclipIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551" />
  </SvgIcon>;
}

export function XIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M18 6 6 18" /><path d="m6 6 12 12" />
    </SvgIcon>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" /><circle cx="12" cy="12" r="3" />
    </SvgIcon>
  );
}

export function HomeIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
      <path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </SvgIcon>
  );
}

export function FolderGit2Icon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M18 19a5 5 0 0 1-5-5v8" />
      <path d="M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5" />
      <circle cx="13" cy="12" r="2" />
      <circle cx="20" cy="19" r="2" />
    </SvgIcon>
  );
}

export function WallpaperIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M12 17v4" /><path d="M8 21h8" /><path d="m9 17 6.1-6.1a2 2 0 0 1 2.81.01L22 15" />
      <circle cx="8" cy="9" r="2" /><rect x="2" y="3" width="20" height="14" rx="2" />
    </SvgIcon>
  );
}

export function AppWindowIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="M10 4v4" /><path d="M2 8h20" /><path d="M6 4v4" />
    </SvgIcon>
  );
}

export function RefreshCwIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </SvgIcon>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
    </SvgIcon>
  );
}

export function PauseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="14" y="3" width="5" height="18" rx="1" />
      <rect x="5" y="3" width="5" height="18" rx="1" />
    </SvgIcon>
  );
}

export function ClockIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </SvgIcon>
  );
}

export function TriangleIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M13.73 4a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /></SvgIcon>;
}

export function DiamondIcon(props: IconProps & { mode?: SvgIconMode }) {
  return <SvgIcon {...props}><path d="M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41l-7.59-7.59a2.41 2.41 0 0 0-3.41 0Z" /></SvgIcon>;
}

export function TriangleAlertIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" /><path d="M12 17h.01" />
    </SvgIcon>
  );
}

export function CircleAlertIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" x2="12" y1="8" y2="12" />
      <line x1="12" x2="12.01" y1="16" y2="16" />
    </SvgIcon>
  );
}

export function PinIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </SvgIcon>
  );
}

export function FolderClosedIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></SvgIcon>;
}

export function FolderOpenIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" /></SvgIcon>;
}

export function FolderOutputIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M2 13h8" /><path d="M2 7.37V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-1.796-1" /><path d="m5 10-3 3 3 3" /></SvgIcon>;
}

export function FolderPlusIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 10v6" /><path d="M9 13h6" /><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></SvgIcon>;
}

export function FolderXIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /><path d="m9.5 10.5 5 5" /><path d="m14.5 10.5-5 5" /></SvgIcon>;
}

export function PencilIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /><path d="m15 5 4 4" /></SvgIcon>;
}

export function FolderInputIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1" /><path d="M2 13h10" /><path d="m9 16 3-3-3-3" /></SvgIcon>;
}

export function LockIcon(props: IconProps) {
  return <SvgIcon {...props}><rect width="18" height="11" x="3" y="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></SvgIcon>;
}

export function UnlockIcon(props: IconProps) {
  return <SvgIcon {...props}><rect width="18" height="11" x="3" y="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 9.9-1" /></SvgIcon>;
}

export function ArrowUpFromLineIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m18 9-6-6-6 6" /><path d="M12 3v14" /><path d="M5 21h14" /></SvgIcon>;
}

export function KeyRoundIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
    <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />
  </SvgIcon>;
}

export function KeyRoundOffIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M19.37 13.713a6.5 6.5 0 10-9.083-9.082" />
    <path d="m2 2 20 20" />
    <path d="M9.066 9.066A6.5 6.5 0 009.4 10.6l-6.814 6.814A2 2 0 002 18.828V21a1 1 0 001 1h3a1 1 0 001-1v-1a1 1 0 011-1h1a1 1 0 001-1v-1a1 1 0 011-1h.172a2 2 0 001.414-.586l.814-.814a6.5 6.5 0 001.534.334" />
    <circle cx="16.5" cy="7.5" r="0.5" fill="currentColor" />
  </SvgIcon>;
}

const bubblePath = "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719";

function MessageCircleGlyph({ paths, ...props }: IconProps & { paths: readonly string[] }) {
  return <SvgIcon {...props}>{paths.map((path) => <path d={path} key={path} />)}</SvgIcon>;
}

export function MessageCircleIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={[bubblePath]} />; }
export function ScrollIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M19 17V5a2 2 0 0 0-2-2H4" />
    <path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3" />
  </SvgIcon>;
}
export function OctagonXIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m15 9-6 6" />
    <path d="M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z" />
    <path d="m9 9 6 6" />
  </SvgIcon>;
}
export function TextAlignJustifyIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M3 5h18" /><path d="M3 12h18" /><path d="M3 19h18" /></SvgIcon>;
}

export function MessageCircleDashedIcon(props: IconProps) {
  return <MessageCircleGlyph {...props} paths={["M10.1 2.182a10 10 0 0 1 3.8 0", "M13.9 21.818a10 10 0 0 1-3.8 0", "M17.609 3.72a10 10 0 0 1 2.69 2.7", "M2.182 13.9a10 10 0 0 1 0-3.8", "M20.28 17.61a10 10 0 0 1-2.7 2.69", "M21.818 10.1a10 10 0 0 1 0 3.8", "M3.721 6.391a10 10 0 0 1 2.7-2.69", "m6.163 21.117-2.906.85a1 1 0 0 1-1.236-1.169l.965-2.98"]} />;
}
export function SquarePenIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" /></SvgIcon>;
}
export function MessageCircleQuestionMarkIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={[bubblePath, "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 17h.01"]} />; }
export function MessageCircleCheckIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={[bubblePath, "m9 12 2 2 4-4"]} />; }
export function MessageCircleGitCommitIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={[bubblePath, "M7.5 12h2.9m3.2 0h2.9", "M13.6 12a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0"]} />; }
export function MessageCircleMoreIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={[bubblePath, "M8 12h.01", "M12 12h.01", "M16 12h.01"]} />; }
export function MessageCircleXIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={[bubblePath, "m15 9-6 6", "m9 9 6 6"]} />; }
export function MessagesCircleIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M19.95 10.05a7 7 0 0 1 1.412 7.872 1 1 0 0 0-.058.787l.675 2.089a1 1 0 0 1-1.236 1.168l-2.155-.631a1 1 0 0 0-.745.06 7 7 0 0 1-7.793-1.445" />
      <path d="M2.696 12.708a1 1 0 0 0-.058-.785 7 7 0 1 1 3.518 3.473 1 1 0 0 0-.744-.061l-2.155.63a1 1 0 0 1-1.236-1.167z" />
    </SvgIcon>
  );
}
export function CheckCheckIcon(props: IconProps) { return <MessageCircleGlyph {...props} paths={["M18 6 7 17l-5-5", "m22 10-7.5 7.5L13 16"]} />; }
export function ArrowUpIcon(props: IconProps) { return <SvgIcon {...props}><path d="m5 12 7-7 7 7" /><path d="M12 19V5" /></SvgIcon>; }
export function ArrowDownIcon(props: IconProps) { return <SvgIcon {...props}><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></SvgIcon>; }
export function ArrowDownToLineIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 17V3" /><path d="m6 11 6 6 6-6" /><path d="M19 21H5" /></SvgIcon>;
}
export function DatabaseArrowUpIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M19 22v-6" /><path d="M21 12.536V5" /><path d="m22 19-3-3-3 3" />
      <path d="M3 12A9 3 0 0 0 14.457 14.886" /><path d="M3 5V19A9 3 0 0 0 13.318 21.968" /><ellipse cx="12" cy="5" rx="9" ry="3" />
    </SvgIcon>
  );
}
export function AlarmClockIcon(props: IconProps) { return <SvgIcon {...props}><circle cx="12" cy="13" r="8" /><path d="M12 9v4l2 2" /><path d="M5 3 2 6" /><path d="m22 6-3-3" /><path d="M6.38 18.7 4 21" /><path d="M17.64 18.67 20 21" /></SvgIcon>; }
export function ZzzIcon(props: IconProps) { return <SvgIcon {...props}><path d="M4 11h8l-8 10h8" /><path d="M15 4h5l-5 8h5" /></SvgIcon>; }

export function PennantIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M6 22V2.8a.8.8 0 0 1 1.17-.71l11.38 5.69a.8.8 0 0 1 0 1.44L6 15.5" />
    </SvgIcon>
  );
}

export function ArrowRightIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M5 12h14" /><path d="m12 5 7 7-7 7" />
    </SvgIcon>
  );
}

export function ArchiveIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </SvgIcon>
  );
}

export function WrapTextIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="m16 16-3 3 3 3" />
      <path d="M3 12h14.5a1 1 0 0 1 0 7H13" />
      <path d="M3 19h6" /><path d="M3 5h18" />
    </SvgIcon>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /><circle cx="12" cy="12" r="3" />
    </SvgIcon>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </SvgIcon>
  );
}

export function MoreVerticalIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="12" cy="12" r="1" /><circle cx="12" cy="5" r="1" /><circle cx="12" cy="19" r="1" />
    </SvgIcon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <SvgIcon {...props}><path d="M20 6 9 17l-5-5" /></SvgIcon>
  );
}

export function LinkIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </SvgIcon>
  );
}

export function UnlinkIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71" />
      <path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71" />
      <path d="M8 2v3" /><path d="M2 8h3" /><path d="M16 19v3" /><path d="M19 16h3" />
    </SvgIcon>
  );
}

export function ChartNoAxesCombinedIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M12 16v5" /><path d="M16 14.639V21" /><path d="M20 10.656V21" /><path d="m22 3-8.646 8.646a.5.5 0 0 1-.708 0L9.354 8.354a.5.5 0 0 0-.707 0L2 15" /><path d="M4 18.463V21" /><path d="M8 14.656V21" />
    </SvgIcon>
  );
}

export function AsteriskIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M12 5v14" />
      <path d="m18.065 8.496-12.125 7" />
      <path d="m5.94 8.504 12.125 7" />
    </SvgIcon>
  );
}

export function AsteriskOffIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <g transform="translate(-1.286 0.772)">
        <path d="M12 12v7" />
        <path d="m12 12-6.06 3.496" />
        <path d="m5.94 8.504 6.06 3.496" />
      </g>
      <path d="M6.064 5.022 14.914 19.772" />
      <g transform="translate(0.013 0.022)">
        <path d="M12 5v3" />
        <path d="M18.065 8.496 13.732 11" />
        <path d="M18.065 15.504 15.467 14.004" />
      </g>
    </SvgIcon>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </SvgIcon>
  );
}

export function SparkleIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M13.2 3.9 14.82 8.64 19.5 10.2 14.82 11.76 13.2 16.5 11.58 11.76 6.9 10.2 11.58 8.64 13.2 3.9Z" />
      <path d="M6 15 6.78 17.22 9 18 6.78 18.78 6 21 5.22 18.78 3 18 5.22 17.22 6 15Z" />
    </SvgIcon>
  );
}

export function FilePlusIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" /><path d="M14 2v5a1 1 0 0 0 1 1h5" /><path d="M9 15h6" /><path d="M12 18v-6" />
  </SvgIcon>;
}

export function SquareSparkleIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11 15H7" />
    <path d="M15.41 2.49a.6.6 0 0 1 1.18 0l.63 3.334a1.2 1.2 0 0 0 .956.955l3.334.631a.6.6 0 0 1 0 1.18l-3.334.63a1.2 1.2 0 0 0-.955.956l-.631 3.334a.6.6 0 0 1-1.18 0l-.63-3.334a1.2 1.2 0 0 0-.956-.955L10.49 8.59a.6.6 0 0 1 0-1.18l3.334-.63a1.2 1.2 0 0 0 .955-.956z" />
    <path d="M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" />
    <path d="M9 13v4" />
  </SvgIcon>;
}

export function SquareDashedXIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M5 3a2 2 0 0 0-2 2" /><path d="M19 3a2 2 0 0 1 2 2" /><path d="M21 19a2 2 0 0 1-2 2" /><path d="M5 21a2 2 0 0 1-2-2" />
    <path d="M9 3h1" /><path d="M9 21h1" /><path d="M14 3h1" /><path d="M14 21h1" /><path d="M3 9v1" /><path d="M21 9v1" /><path d="M3 14v1" /><path d="M21 14v1" />
    <path d="m15 9-6 6" /><path d="m9 9 6 6" />
  </SvgIcon>;
}

export function SquareArrowRightIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect width="18" height="18" x="3" y="3" rx="2" /><path d="M8 12h8" /><path d="m12 16 4-4-4-4" />
  </SvgIcon>;
}

export function SendHorizontalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M3.714 3.048a.498.498 0 0 0-.683.627L5 10l5.4 1.5q1.8.5 0 1L5 14l-1.968 6.325a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z" />
  </SvgIcon>;
}

export function SquareIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect width="18" height="18" x="3" y="3" rx="2" />
  </SvgIcon>;
}

export function EyeOffIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" /><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" /><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" /><path d="m2 2 20 20" />
  </SvgIcon>;
}

export function ExternalLinkIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
  </SvgIcon>;
}

export function DownloadIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" />
  </SvgIcon>;
}

export function SearchIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m21 21-4.34-4.34" /><circle cx="11" cy="11" r="8" />
  </SvgIcon>;
}

export function ChevronDownIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m6 9 6 6 6-6" /></SvgIcon>;
}

export function ChevronUpIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m18 15-6-6-6 6" /></SvgIcon>;
}

export function CompactIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M4 3H2" /><path d="M10 3H8" /><path d="M16 3h-2" /><path d="M22 3h-2" />
    <path d="m18 13-6-6-6 6" /><path d="M12 7v14" />
  </SvgIcon>;
}

export function ListIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M3 5h.01" /><path d="M3 12h.01" /><path d="M3 19h.01" />
    <path d="M8 5h13" /><path d="M8 12h13" /><path d="M8 19h7" />
  </SvgIcon>;
}

export function ListEndIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M16 5H3" /><path d="M16 12H3" /><path d="M9 19H3" />
    <path d="m16 16-3 3 3 3" /><path d="M21 5v12a2 2 0 0 1-2 2h-6" />
  </SvgIcon>;
}

export function EllipsisIcon(props: IconProps) {
  return <SvgIcon {...props}><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" /></SvgIcon>;
}

export function SlashIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m16 3-8 18" /></SvgIcon>;
}

export function FeatherIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M14.086 18.412A2 2 0 0 1 12.67 19H5v-7.672a2 2 0 0 1 .586-1.414L11.75 3.75a6 6 0 1 1 8.49 8.49z" />
    <path d="M16 8 2 22" /><path d="M17.488 15H9" />
  </SvgIcon>;
}

export function FoldVerticalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 22v-6" /><path d="M12 8V2" /><path d="M4 12H2" /><path d="M10 12H8" /><path d="M16 12h-2" /><path d="M22 12h-2" /><path d="m15 19-3-3-3 3" /><path d="m15 5-3 3-3-3" />
  </SvgIcon>;
}

export function UnfoldVerticalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 22v-6" /><path d="M12 8V2" /><path d="M4 12H2" /><path d="M10 12H8" /><path d="M16 12h-2" /><path d="M22 12h-2" /><path d="m15 19-3 3-3-3" /><path d="m15 5-3-3-3 3" />
  </SvgIcon>;
}

export function FoldHorizontalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M2 12h6" /><path d="M22 12h-6" /><path d="M12 2v2" /><path d="M12 8v2" /><path d="M12 14v2" /><path d="M12 20v2" /><path d="m19 9-3 3 3 3" /><path d="m5 15 3-3-3-3" />
  </SvgIcon>;
}

export function UnfoldHorizontalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M16 12h6" /><path d="M8 12H2" /><path d="M12 2v2" /><path d="M12 8v2" /><path d="M12 14v2" /><path d="M12 20v2" /><path d="m19 15 3-3-3-3" /><path d="m5 9-3 3 3 3" />
  </SvgIcon>;
}

export function MaximizeIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M8 3H5a2 2 0 0 0-2 2v3" /><path d="M21 8V5a2 2 0 0 0-2-2h-3" /><path d="M3 16v3a2 2 0 0 0 2 2h3" /><path d="M16 21h3a2 2 0 0 0 2-2v-3" />
  </SvgIcon>;
}

export function BoldIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8" /></SvgIcon>;
}

export function ItalicIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M19 4h-9" /><path d="M14 20H5" /><path d="M15 4 9 20" /></SvgIcon>;
}

export function CodeIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m16 18 6-6-6-6" /><path d="m8 6-6 6 6 6" /></SvgIcon>;
}

const headingStem = ["M4 12h8", "M4 18V6", "M12 18V6"];

export function Heading1Icon(props: IconProps) {
  return <SvgIcon {...props}>{[...headingStem, "m17 12 3-2v8"].map((path) => <path d={path} key={path} />)}</SvgIcon>;
}

export function Heading2Icon(props: IconProps) {
  return <SvgIcon {...props}>{[...headingStem, "M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1"].map((path) => <path d={path} key={path} />)}</SvgIcon>;
}

export function Heading3Icon(props: IconProps) {
  return <SvgIcon {...props}>
    {[...headingStem, "M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2", "M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2"].map((path) => <path d={path} key={path} />)}
  </SvgIcon>;
}

export function TextQuoteIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M17 5H3" /><path d="M21 12H8" /><path d="M21 19H8" /><path d="M3 12v7" /></SvgIcon>;
}

export function ListOrderedIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11 5h10" /><path d="M11 12h10" /><path d="M11 19h10" /><path d="M4 4h1v5" /><path d="M4 9h2" />
    <path d="M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02" />
  </SvgIcon>;
}

export function TagIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
    <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
  </SvgIcon>;
}

export function GripVerticalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <circle cx="9" cy="12" r="1" /><circle cx="9" cy="5" r="1" /><circle cx="9" cy="19" r="1" />
    <circle cx="15" cy="12" r="1" /><circle cx="15" cy="5" r="1" /><circle cx="15" cy="19" r="1" />
  </SvgIcon>;
}

export function MessageSquareIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />
  </SvgIcon>;
}

export function MessageSquareTextIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />
    <path d="M7 11h10" /><path d="M7 15h6" /><path d="M7 7h8" />
  </SvgIcon>;
}

export function SparklesIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z" />
    <path d="M20 2v4" /><path d="M22 4h-4" /><circle cx="4" cy="20" r="2" />
  </SvgIcon>;
}

export function DiffIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 4 L12 14" /><path d="M7 20 L17 20" /><path d="M7 9 L17 9" /></SvgIcon>;
}

export function GitCompareIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" />
    <path d="M13 6h3a2 2 0 0 1 2 2v7" /><path d="M11 18H8a2 2 0 0 1-2-2V9" />
  </SvgIcon>;
}

export function FileCodeCornerIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M4 12.15V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2h-3.35" />
    <path d="M14 2v5a1 1 0 0 0 1 1h5" /><path d="m5 16-3 3 3 3" /><path d="m9 22 3-3-3-3" />
  </SvgIcon>;
}

export function RemoveFormattingIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M4 7V4h16v3" /><path d="M5 20h6" /><path d="M13 4 8 20" /><path d="m15 15 5 5" /><path d="m20 15-5 5" />
  </SvgIcon>;
}

export function SquareCodeIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m10 9-3 3 3 3" /><path d="m14 15 3-3-3-3" /><rect x="3" y="3" width="18" height="18" rx="2" /></SvgIcon>;
}

export function TableIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 3v18" /><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M3 9h18" /><path d="M3 15h18" /></SvgIcon>;
}

const filePaths = [
  "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
  "M14 2v5a1 1 0 0 0 1 1h5",
];

function FileOutlineIcon({ children, ...props }: IconProps) {
  return <SvgIcon {...props}>{filePaths.map((path) => <path d={path} key={path} />)}{children}</SvgIcon>;
}

export function FileIcon(props: IconProps) {
  return <FileOutlineIcon {...props} />;
}

export function FileImportIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M14 2a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2" />
    <path d="M4 9V4a2 2 0 0 1 2-2h8" />
    <path d="M14 2v5a1 1 0 0 0 1 1h5" />
    <path d="M4 14.5h8" />
    <path d="M7.5 11 4 14.5 7.5 18" />
  </SvgIcon>;
}

export function FileTextIcon(props: IconProps) {
  return <FileOutlineIcon {...props}><path d="M10 9H8" /><path d="M16 13H8" /><path d="M16 17H8" /></FileOutlineIcon>;
}

export function FileCodeIcon(props: IconProps) {
  return <FileOutlineIcon {...props}><path d="M10 12.5 8 15l2 2.5" /><path d="m14 12.5 2 2.5-2 2.5" /></FileOutlineIcon>;
}

export function FileImageIcon(props: IconProps) {
  return <FileOutlineIcon {...props}><circle cx="10" cy="12" r="2" /><path d="m20 17-1.296-1.296a2.41 2.41 0 0 0-3.408 0L9 22" /></FileOutlineIcon>;
}

export function Undo2Icon(props: IconProps) {
  return <SvgIcon {...props}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" /></SvgIcon>;
}

export function Redo2Icon(props: IconProps) {
  return <SvgIcon {...props}><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13" /></SvgIcon>;
}

export function Grid3x3Icon(props: IconProps) {
  return <SvgIcon {...props}><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M3 9h18M3 15h18M9 3v18M15 3v18" /></SvgIcon>;
}

export function MousePointerIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z" /></SvgIcon>;
}

export function KeyboardIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M10 8h.01" /><path d="M12 12h.01" /><path d="M14 8h.01" /><path d="M16 12h.01" /><path d="M18 8h.01" />
    <path d="M6 8h.01" /><path d="M7 16h10" /><path d="M8 12h.01" /><rect width="20" height="16" x="2" y="4" rx="2" />
  </SvgIcon>;
}

export function TextCursorInputIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 20h-1a2 2 0 0 1-2-2 2 2 0 0 1-2 2H6" /><path d="M13 8h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7" />
    <path d="M5 16H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h1" /><path d="M6 4h1a2 2 0 0 1 2 2 2 2 0 0 1 2-2h1" /><path d="M9 6v12" />
  </SvgIcon>;
}

export function HighlighterIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m9 11-6 6v3h9l3-3" /><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" /></SvgIcon>;
}

export function PenToolIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M15.707 21.293a1 1 0 0 1-1.414 0l-1.586-1.586a1 1 0 0 1 0-1.414l5.586-5.586a1 1 0 0 1 1.414 0l1.586 1.586a1 1 0 0 1 0 1.414z" />
    <path d="m18 13-1.375-6.874a1 1 0 0 0-.746-.776L3.235 2.028a1 1 0 0 0-1.207 1.207L5.35 15.879a1 1 0 0 0 .776.746L13 18" />
    <path d="m2.3 2.3 7.286 7.286" /><circle cx="11" cy="11" r="2" />
  </SvgIcon>;
}

export function CircleIcon(props: IconProps) {
  return <SvgIcon {...props}><circle cx="12" cy="12" r="10" /></SvgIcon>;
}

export function MoonIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" />
  </SvgIcon>;
}

export function CircleDotIcon(props: IconProps) {
  return <SvgIcon {...props}><circle cx="12" cy="12" r="10" /><circle cx="12" cy="12" r="1" /></SvgIcon>;
}

export function FlipHorizontalIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m3 7 5 5-5 5V7M21 7l-5 5 5 5V7M12 20v2M12 14v2M12 8v2M12 2v2" /></SvgIcon>;
}

export function FlipVerticalIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="m17 3-5 5-5-5h10M17 21l-5-5-5 5h10M4 12H2M10 12H8M16 12h-2M22 12h-2" /></SvgIcon>;
}

export function PaletteIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z" />
    <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" /><circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
    <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" /><circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
  </SvgIcon>;
}

export function RulerIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z" />
    <path d="m14.5 12.5 2-2M11.5 9.5l2-2M8.5 6.5l2-2M17.5 15.5l2-2" />
  </SvgIcon>;
}

export function MagnetIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m12 15 4 4" />
    <path d="M2.352 10.648a1.205 1.205 0 0 0 0 1.704l2.296 2.296a1.205 1.205 0 0 0 1.704 0l6.029-6.029a1 1 0 1 1 3 3l-6.029 6.029a1.205 1.205 0 0 0 0 1.704l2.296 2.296a1.205 1.205 0 0 0 1.704 0l6.365-6.367A1 1 0 0 0 8.716 4.282z" />
    <path d="m5 8 4 4" />
  </SvgIcon>;
}

export function MagnetOffIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11.648 21.648 9.352 19.352M13.352 21.648A1.205 1.205 0 0 1 11.648 21.648M2.352 12.352A1.205 1.205 0 0 1 2.352 10.648" />
    <path d="M4.648 14.648 2.352 12.352M6.352 14.648A1.205 1.205 0 0 1 4.648 14.648M9.352 19.352A1.205 1.205 0 0 1 9.352 17.648" />
    <path d="M12.5 8.49A2.14 2.14 0 0 1 15.5 11.5M12.5 8.49 10.5 10.5M14.5 20.5 13.5 21.5M15.5 11.5 13.5 13.51" />
    <path d="M19.56 15.436A7.78 7.78 0 0 0 8.567 4.436M19.56 15.436 17.493 17.5M2 2 22 22M2.352 10.648 3.5 9.5" />
    <path d="M7.5 13.5 6.352 14.648M8.567 4.436 6.5 6.5M9.352 17.648 10.648 16.352" />
  </SvgIcon>;
}

export function SaveAsIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M10 2v3a1 1 0 0 0 1 1h5M18 18v-6a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6M18 22H4a2 2 0 0 1-2-2V6" />
    <path d="M8 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9.172a2 2 0 0 1 1.414.586l2.828 2.828A2 2 0 0 1 22 6.828V16a2 2 0 0 1-2.01 2z" />
  </SvgIcon>;
}

export function WandSparklesIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72" />
    <path d="m14 7 3 3M5 6v4M19 14v4M10 2v2M7 8H3M21 16h-4M11 3H9" />
  </SvgIcon>;
}

const FLAG_PATH = "M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528";

export function FlagIcon(props: IconProps) {
  return <SvgIcon {...props}><path d={FLAG_PATH} /></SvgIcon>;
}

export function FlagFilledIcon(props: IconProps) {
  return <SvgIcon {...props}><path d={FLAG_PATH} fill="currentColor" /></SvgIcon>;
}

export function ClipboardListIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
    <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <path d="M12 11h4" /><path d="M12 16h4" /><path d="M8 11h.01" /><path d="M8 16h.01" />
  </SvgIcon>;
}

export function BugIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M12 20v-9" /><path d="M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z" /><path d="M14.12 3.88 16 2" />
    <path d="M21 21a4 4 0 0 0-3.81-4" /><path d="M21 5a4 4 0 0 1-3.55 3.97" /><path d="M22 13h-4" /><path d="M3 21a4 4 0 0 1 3.81-4" />
    <path d="M3 5a4 4 0 0 0 3.55 3.97" /><path d="M6 13H2" /><path d="m8 2 1.88 1.88" /><path d="M9 7.13V6a3 3 0 1 1 6 0v1.13" />
  </SvgIcon>;
}

export function MegaphoneIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11 6a13 13 0 0 0 8.4-2.8A1 1 0 0 1 21 4v12a1 1 0 0 1-1.6.8A13 13 0 0 0 11 14H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z" />
    <path d="M6 14a12 12 0 0 0 2.4 7.2 2 2 0 0 0 3.2-2.4A8 8 0 0 1 10 14" /><path d="M8 6v8" />
  </SvgIcon>;
}

export function NetworkIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <rect x="16" y="16" width="6" height="6" rx="1" /><rect x="2" y="16" width="6" height="6" rx="1" />
    <rect x="9" y="2" width="6" height="6" rx="1" /><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3" /><path d="M12 12V8" />
  </SvgIcon>;
}

export function CalendarClockIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M16 14v2.2l1.6 1" /><path d="M16 2v3" /><path d="M21 7.338V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h2.338" />
    <path d="M3 9h5.859" /><path d="M8 2v3" /><circle cx="16" cy="16" r="6" />
  </SvgIcon>;
}

export function GitArcCleanClaimIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11 2v2" /><path d="M12 3h-2" /><path d="M13.5 10.5 22 2" /><path d="M14.734 13.841a2 2 0 0 0-.314-2.42L12.58 9.58a2 2 0 0 0-2.421-.314l-7.657 4.461A1 1 0 0 0 2.3 15.3l6.403 6.403a1 1 0 0 0 1.571-.204z" /><path d="M20 15v4" /><path d="M22 17h-4" /><path d="M4 4v4" /><path d="m5 18 2-2" /><path d="M6 6H2" /><path d="m7.699 10.7 5.602 5.601" />
  </SvgIcon>;
}

export function GitArcDirtyClaimIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M13.5 10.5 22 2" /><path d="M14.734 13.841a2 2 0 0 0-.314-2.42L12.58 9.58a2 2 0 0 0-2.421-.314l-7.657 4.461A1 1 0 0 0 2.3 15.3l6.403 6.403a1 1 0 0 0 1.571-.204z" /><path d="m5 18 2-2" /><path d="m7.699 10.7 5.602 5.601" />
  </SvgIcon>;
}

export function PennantDashedIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M6 6V3l2.7 1.3" /><path d="m11.15 5.48 2.7 1.3" /><path d="m16.3 7.95 2.7 1.3-2.7 1.3" /><path d="m13.85 11.73-2.7 1.3" /><path d="m8.7 14.2-2.7 1.3v-3" /><path d="M6 9.78V8.72" /><path d="M6 22v-3.75" />
  </SvgIcon>;
}

export function PennantOffIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M7.5 22V7.5" />
    <path d="m12.83 12.83-5.33 2.67" />
    <path d="m2 2 20 20" />
    <path d="M7.5 2 20.05 7.78a.8.8 0 0 1 0 1.44l-3.75 1.88" />
  </SvgIcon>;
}

export function SquareXIcon(props: IconProps) {
  return <SvgIcon {...props}><rect height="18" rx="2" ry="2" width="18" x="3" y="3" /><path d="m15 9-6 6" /><path d="m9 9 6 6" /></SvgIcon>;
}

export function GitArcWaitIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M5 22h14" /><path d="M5 2h14" /><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" /><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" /></SvgIcon>;
}

export function GitArcStackIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z" /><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12" /><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17" /></SvgIcon>;
}

export function GitArcFoldIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M11.5 18 A3 3 0 0 1 8.5 21" /><path d="M11.5 6 A3 3 0 0 1 8.5 9" /><path d="M11.5 6.5 L14.853 6.503" />
    <path d="M15.5 15.5 L15.5 11.5" /><path d="M15.5 15.5 L17.5 13.5" /><path d="M15.5 15.5 L19.5 15.5" />
    <path d="M17.5 13.5 A4 4 0 0 0 14.853 6.503" /><path d="M5.5 18 A3 3 0 0 1 8.5 15" /><path d="M5.5 6 A3 3 0 0 1 8.5 3" />
    <path d="M8.5 15 A3 3 0 0 1 11.5 18" /><path d="M8.5 15 L8.5 9" /><path d="M8.5 21 A3 3 0 0 1 5.5 18" />
    <path d="M8.5 3 A3 3 0 0 1 11.5 6" /><path d="M8.5 9 A3 3 0 0 1 5.5 6" />
  </SvgIcon>;
}

export function GitArcUnstackIcon(props: IconProps) {
  return <SvgIcon {...props}><path d="M12 12V2" /><path d="M2 17.002a1 1 0 00.58.91l8.6 3.91a2 2 0 001.65 0l8.58-3.9a1 1 0 00.59-.92" /><path d="M7.674 8.774 2.58 11.09a1 1 0 000 1.822l8.6 3.91a2 2 0 001.65 0l8.58-3.9a1 1 0 00.59-.92 1 1 0 00-.59-.922l-5.078-2.308" /><path d="m9 5 3-3 3 3" /></SvgIcon>;
}

export function GitArcProposalIcon(props: IconProps) {
  return <SvgIcon {...props}>
    <path d="M8 3h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8" />
    <path d="M9 8h7" /><path d="M10.5 12h7" /><path d="M9 16h5" />
    <path d="M4 3v6" /><circle cx="4" cy="12" r="3" /><path d="M4 15v6" />
  </SvgIcon>;
}

export function GitArcIcon({ action, ...props }: IconProps & { action: GitArcCommandAction }) {
  if (action === "stash" || action === "unstash") return <ArchiveIcon {...props} />;
  if (action === "stack") return <GitArcStackIcon {...props} />;
  if (action === "unstack") return <GitArcUnstackIcon {...props} />;
  if (action === "plan" || action === "scope" || action === "status") {
    return <SvgIcon {...props}><path d="M14 21h1" /><path d="M14 3h1" /><path d="M19 3a2 2 0 0 1 2 2" /><path d="M21 14v1" /><path d="M21 19a2 2 0 0 1-2 2" /><path d="M21 9v1" /><path d="M3 14v1" /><path d="M3 9v1" /><path d="M5 21a2 2 0 0 1-2-2" /><path d="M5 3a2 2 0 0 0-2 2" /><path d="M7 12h10" /><path d="M7 16h6" /><path d="M7 8h8" /><path d="M9 21h1" /><path d="M9 3h1" /></SvgIcon>;
  }
  if (action === "start" || action === "continue" || action === "planStart") {
    return <SvgIcon {...props}><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 9.003a1 1 0 0 1 1.517-.859l4.997 2.997a1 1 0 0 1 0 1.718l-4.997 2.997A1 1 0 0 1 9 14.996z" /></SvgIcon>;
  }
  if (action === "claims" || action === "adopt" || action === "release") {
    return <SvgIcon {...props}><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M8 12h8" />{action !== "release" ? <path d="M12 8v8" /> : null}</SvgIcon>;
  }
  if (action === "edit") return <FileUpdateIcon {...props} />;
  // Proposals share the commit glyph every commit display uses.
  if (action === "propose") return <GitArcProposalIcon {...props} />;
  if (action === "rescind") {
    return <SvgIcon {...props}><path d="M13.657 8H15" /><path d="m2 2 20 20" /><path d="M20.414 20.414A2 2 0 0 1 19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 .586-1.414" /><path d="M7 12h5" /><path d="M7 16h6" /><path d="M7 8h1" /><path d="M8.657 3H19a2 2 0 0 1 2 2v10.343" /></SvgIcon>;
  }
  if (action === "unknown") {
    return <SvgIcon {...props}><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M7 8h8" /><path d="M7 12h10" /><path d="M7 16h6" /></SvgIcon>;
  }
  if (action === "compare" || action === "diff") {
    return <SvgIcon {...props}><path d="M16 12v2a2 2 0 0 1-2 2H9a1 1 0 0 0-1 1v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2h0" /><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3a1 1 0 0 1-1 1h-5a2 2 0 0 0-2 2v2" /></SvgIcon>;
  }
  return <SvgIcon {...props}><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M10.125 13.25 7 10.125l3.125-3.125" /><path d="M7 10.125h6.5625a3.4375 3.4375 0 0 1 3.4375 3.4375A3.4375 3.4375 0 0 1 13.5625 17H11.375" /></SvgIcon>;
}

export function ThumbsUpIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88" />
      <path d="M7 10v12" />
    </SvgIcon>
  );
}

export function ThumbsDownIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88" />
      <path d="M17 14V2" />
    </SvgIcon>
  );
}

export function FaceConfusedIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12.51 14.5 L16.51 14.5" />
      <path d="M15 10.5 L15 9" />
      <path d="M9 10 L9 7" />
      <path d="M9.009 16.161 A4.5 4.5 0 0 1 12.51 14.5" />
    </SvgIcon>
  );
}

export function BanIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M4.929 4.929 19.07 19.071" />
    </SvgIcon>
  );
}

export const BinIcon = Trash2Icon;
export const SidebarCollapseIcon = PanelLeftCloseIcon;
export const SidebarExpandIcon = PanelLeftOpenIcon;
export const PanelCloseIcon = XIcon;
export const GearIcon = SettingsIcon;
export const ProjectIcon = FolderGit2Icon;
export const BrowserSessionIcon = AppWindowIcon;
export const ReloadIcon = RefreshCwIcon;
export const StopIcon = SquareIcon;
export const WarningIcon = TriangleAlertIcon;
export const DraftThreadIcon = MessageCircleDashedIcon;
export const ComposerDraftIcon = SquarePenIcon;
export const NeedsAttentionThreadIcon = MessageCircleQuestionMarkIcon;
export const CompletedThreadIcon = MessageCircleCheckIcon;
export const ProposedCommitThreadIcon = MessageCircleGitCommitIcon;
export const WorkingThreadIcon = MessageCircleMoreIcon;
export const StoppedThreadIcon = MessageCircleXIcon;
export const DiscardDraftIcon = XIcon;
export const SettleThreadIcon = CheckCheckIcon;
export const RestoreThreadIcon = ArrowUpIcon;
export const UnsnoozeThreadIcon = AlarmClockIcon;
export const SnoozedThreadIcon = ZzzIcon;
export const OpenThreadIcon = ArrowRightIcon;
export const PreviewIcon = EyeIcon;
export const StatsIcon = ChartNoAxesCombinedIcon;
export const FileUpdateIcon = SquarePenIcon;
export const FileAddIcon = SquareSparkleIcon;
export const FileDeleteIcon = SquareDashedXIcon;
export const FileMoveIcon = SquareArrowRightIcon;
export const BackArrowIcon = ChevronLeftIcon;
export const QuestionnaireListIcon = ListIcon;
export const FoldWorkedRunIcon = FoldVerticalIcon;
export const UnfoldWorkedRunIcon = UnfoldVerticalIcon;
export const ReapplyTitleIcon = Undo2Icon;
export const TitleCommandIcon = FlagIcon;
export const GitArcConflictIcon = SquareXIcon;
export const GitArcClaimIcon = PennantIcon;
export const GitArcUnclaimIcon = PennantOffIcon;
export const GitArcPlanClaimIcon = PennantDashedIcon;
