/*
 * Exports:
 * - default MarkdownEditorToolbar: the markdown editor's persistent toolbar: the shared Display menu (editing mode,
 *   source, change markers and the diff against sealed), formatting, links, code blocks, tables, comments, suggest-mode
 *   mark tags and the shared file actions, acting on the editor selection without taking it.
 */
"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import type { MarkTag } from "workbench-shared/workbench/settings/mark-tags";
import { describeKeybind, EDITOR_COMMANDS, markTagKeybind, shownKeybind, type EditorCommand } from "../../../workbench/editor/editor-commands";
import { markTagColorValue } from "../../../workbench/editor/mark-tag-styles";
import type { ReviewMode } from "../../../workbench/editor/WorkbenchSuggestionController";
import type { EditorToolbarState } from "../../../workbench/WorkbenchEditorClient";
import type { WorkbenchFilePanelClient } from "../../../workbench/WorkbenchFilePanelClient";
import IconButton from "../../ui/IconButton";
import Keybind, { isApplePlatform } from "../../ui/Keybind";
import TooltipWarmSection from "../../ui/TooltipWarmSection";
import PressDragMenu from "../../ui/PressDragMenu";
import WorkbenchDisplayMenu from "../display/WorkbenchDisplayMenu";
import WorkbenchFileActions from "../file-actions/WorkbenchFileActions";
import { commandTooltip, EDITOR_TOOLTIP } from "./editor-tooltips";
import {
  BoldIcon,
  ChevronDownIcon,
  CodeIcon,
  DiffIcon,
  FileCodeCornerIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListOrderedIcon,
  FeatherIcon,
  MessageSquareTextIcon,
  SparklesIcon,
  SquareCodeIcon,
  TagIcon,
  RemoveFormattingIcon,
  TableIcon,
  TextQuoteIcon,
} from "../workbench-icons";

const DISABLED_STATE: EditorToolbarState = {
  block: null,
  canEditSource: false,
  editable: false,
  inline: { bold: false, code: false, del: false, ins: false, italic: false },
  link: false,
  markTag: null,
  reviewMode: "edit",
  showGitMarkers: false,
  showHeadChanges: false,
  headChanges: 0,
  headAdded: 0,
  headRemoved: 0,
  source: false,
};

const noSubscription = () => () => {};
const disabledState = () => DISABLED_STATE;

interface ToolbarItem {
  command: EditorCommand;
  icon: ReactNode;
  isActive?: (state: EditorToolbarState) => boolean;
}

const GROUPS: ReadonlyArray<readonly ToolbarItem[]> = [
  [
    { command: "bold", icon: <BoldIcon size={16} />, isActive: (state) => state.inline.bold },
    { command: "italic", icon: <ItalicIcon size={16} />, isActive: (state) => state.inline.italic },
    { command: "inline-code", icon: <CodeIcon size={16} />, isActive: (state) => state.inline.code },
    { command: "link", icon: <LinkIcon size={16} />, isActive: (state) => state.link },
    { command: "clear-format", icon: <RemoveFormattingIcon size={16} /> },
  ],
  [
    { command: "h1", icon: <Heading1Icon size={16} />, isActive: (state) => state.block === "h1" },
    { command: "h2", icon: <Heading2Icon size={16} />, isActive: (state) => state.block === "h2" },
    { command: "h3", icon: <Heading3Icon size={16} />, isActive: (state) => state.block === "h3" },
    { command: "quote", icon: <TextQuoteIcon size={16} />, isActive: (state) => state.block === "blockquote" },
    { command: "unordered-list", icon: <ListIcon size={16} />, isActive: (state) => state.block === "ul" },
    { command: "ordered-list", icon: <ListOrderedIcon size={16} />, isActive: (state) => state.block === "ol" },
    { command: "code-block", icon: <SquareCodeIcon size={16} />, isActive: (state) => state.block === "code" },
    { command: "table", icon: <TableIcon size={16} />, isActive: (state) => state.block === "table" },
  ],
  [
    { command: "comment", icon: <MessageSquareTextIcon size={16} /> },
  ],
];

/** The block group, by position in GROUPS, folded into one menu whose button shows the current block. */
const BLOCK_GROUP = 1;

/** One menu for a group of commands: its button shows the active one (or the first), each row its icon, label and keybind. */
function CommandMenu({ client, disabled, items, label, state }: {
  client: WorkbenchFilePanelClient | null; disabled: boolean; items: readonly ToolbarItem[]; label: string; state: EditorToolbarState;
}) {
  const apple = isApplePlatform();
  const active = items.find(item => item.isActive?.(state));
  return (
    <span data-editor-command="block-menu" className="flex shrink-0">
      <PressDragMenu
        label={active ? `${label}: ${EDITOR_COMMANDS[active.command].label}` : label}
        tooltip={label}
        heading={label}
        disabled={disabled}
        triggerAppearance="plain"
        triggerClassName={`
          h-8 gap-0.5 justify-center rounded-lg px-1.5 text-fg/muted enabled:hover:(bg-fg/6 text-text)
          ${active ? "bg-fg/8 text-text" : ""}
        `}
        items={items.map(item => {
          const keybind = shownKeybind(item.command, apple);
          return {
            id: item.command,
            checked: Boolean(item.isActive?.(state)),
            content: (
              <span className="flex min-w-48 items-center gap-2.5">
                <span aria-hidden="true" className="flex shrink-0">{item.icon}</span>
                <span className="min-w-0 flex-1 truncate">{EDITOR_COMMANDS[item.command].label}</span>
                {keybind ? <span className="flex coarse-touch:hidden"><Keybind keys={describeKeybind(keybind, apple)} /></span> : null}
              </span>
            ),
          };
        })}
        onSelect={command => client?.runCommand(command as EditorCommand)}
      >
        {(active ?? items[0]!).icon}
        <ChevronDownIcon size={12} />
      </PressDragMenu>
    </span>
  );
}

const MODE_OPTIONS: ReadonlyArray<{ value: ReviewMode; label: string; icon: ReactNode }> = [
  { icon: <FeatherIcon size={16} />, label: "Edit directly", value: "edit" },
  { icon: <SparklesIcon size={16} />, label: "Suggest changes", value: "suggest" },
];

function ToolbarDivider() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-fg/10" />;
}

/** Suggest mode's tag picker, for pointers and touch; each item shows the Alt shortcut that applies it. */
function MarkTagMenu({ active, client, disabled, tags }: {
  active: string | null;
  client: WorkbenchFilePanelClient | null;
  disabled: boolean;
  tags: readonly MarkTag[];
}) {
  const apple = isApplePlatform();
  const activeTag = tags.find(tag => tag.name === active);
  const label = active ? `Mark tag: ${active}` : "Mark tag";
  return (
    <span data-editor-command="mark-tag" className="flex shrink-0">
      <PressDragMenu
        label={label}
        tooltip={label}
        heading="Mark as"
        disabled={disabled || !tags.length}
        triggerAppearance="plain"
        triggerClassName={`
          size-8 justify-center rounded-lg text-fg/muted enabled:hover:(bg-fg/6 text-text)
          ${active ? "bg-fg/8 text-text" : ""}
        `}
        items={tags.map((tag, position) => ({
          id: tag.name,
          checked: tag.name === active,
          content: (
            <span className="flex min-w-48 items-center gap-2.5">
              <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ background: markTagColorValue(tag.color) }} />
              <span className="min-w-0 flex-1 truncate">{tag.name}</span>
              <span className="flex coarse-touch:hidden"><Keybind keys={describeKeybind(markTagKeybind(position), apple)} /></span>
            </span>
          ),
        }))}
        onSelect={name => client?.applyMarkTag(name)}
      >
        <span className="relative inline-flex">
          <TagIcon size={16} />
          {activeTag ? (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -bottom-0.5 size-[0.42rem] rounded-full ring-2 ring-[var(--app-bg-solid)]"
              style={{ background: markTagColorValue(activeTag.color) }}
            />
          ) : null}
        </span>
      </PressDragMenu>
    </span>
  );
}

export default function MarkdownEditorToolbar({
  className = "",
  client,
  fileActions,
  markTags = [],
}: {
  /** Start and end padding live inside the scroller, so a toolbar spanning the screen never cuts controls off at its edges. */
  className?: string;
  client: WorkbenchFilePanelClient | null;
  /** The file's extras, save and reset, after the toolbar's own undo and redo. */
  fileActions?: Omit<Parameters<typeof WorkbenchFileActions>[0], "history"> | null;
  /** Tags suggest mode offers, in keybind order. */
  markTags?: readonly MarkTag[];
}) {
  const state = useSyncExternalStore(
    client?.subscribeToolbarState ?? noSubscription,
    client?.getToolbarState ?? disabledState,
    disabledState,
  );

  const commandButton = ({ command, icon, isActive }: ToolbarItem) => (
    <IconButton
      key={command}
      label={EDITOR_COMMANDS[command].label}
      tooltip={commandTooltip(command)}
      tooltipOptions={EDITOR_TOOLTIP}
      size="small"
      display="hover-border"
      disabled={!state.editable}
      aria-pressed={isActive ? isActive(state) : undefined}
      className="aria-pressed:bg-fg/8"
      data-editor-command={command}
      onClick={() => client?.runCommand(command)}
    >
      {icon}
    </IconButton>
  );

  return (
    <TooltipWarmSection><div
      role="toolbar"
      aria-label="Markdown formatting"
      className={`flex min-w-0 items-center gap-0.5 py-1.5 overflow-x-auto [scrollbar-width:none] ${className}`}
      // Mouse presses keep focus and selection in the editor; touch presses record the selection to restore.
      onPointerDown={(event) => {
        if ((event.target as Element).closest("[data-editor-command]")) client?.beginToolbarInteraction(event.nativeEvent);
      }}
      onMouseDown={(event) => {
        if ((event.target as Element).closest("[data-editor-command]")) client?.beginToolbarInteraction(event.nativeEvent);
      }}
    >
      <WorkbenchDisplayMenu
        id="markdown-display"
        word={state.reviewMode === "suggest" ? "Suggest" : "Display"}
        accent={state.reviewMode === "suggest"}
        disabled={!state.editable}
        changes={state.headChanges ? {
          shown: state.showHeadChanges, onShow: shown => client?.setShowHeadChanges(shown), added: state.headAdded, removed: state.headRemoved,
        } : null}
        pressed={state.source || state.showGitMarkers}
        lead={[{ id: "editing", kind: "control-group", label: "Editing", presentation: "connected", closeOnSelect: false,
          controls: MODE_OPTIONS.map(option => ({ id: option.value, icon: option.icon, label: option.label,
            checked: state.reviewMode === option.value, onSelect: () => client?.setReviewMode(option.value) })) }]}
        show={[
          { id: "source", icon: <FileCodeCornerIcon size={16} />, label: "Markdown source", checked: state.source,
            disabled: !state.canEditSource, onSelect: () => client?.runCommand("source") },
          // Source mode marks its own changed lines in the code editor's gutter, so these do nothing there.
          { id: "markers", icon: <DiffIcon size={16} />, label: "Change markers beside lines", checked: state.showGitMarkers,
            disabled: state.source, onSelect: () => client?.setShowGitMarkers(!state.showGitMarkers) },
        ]}
      />
      {GROUPS.map((group, index) => (
        <span className="flex shrink-0 items-center gap-0.5" key={index}>
          <ToolbarDivider />
          {index === BLOCK_GROUP
            ? <CommandMenu client={client} disabled={!state.editable} items={group} label="Block style" state={state} />
            : group.map(commandButton)}
          {index === GROUPS.length - 1 && state.reviewMode === "suggest" && !state.source ? (
            <MarkTagMenu active={state.markTag} client={client} disabled={!state.editable} tags={markTags} />
          ) : null}
        </span>
      ))}
      <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-2">
        <WorkbenchFileActions
          {...fileActions}
          history={{
            canUndo: state.editable, canRedo: state.editable, commandAttributes: true,
            onUndo: () => client?.runCommand("undo"), onRedo: () => client?.runCommand("redo"),
          }}
        />
      </span>
    </div></TooltipWarmSection>
  );
}
