/*
 * Exports:
 * - default WorkbenchThreadDetailsSetting: which details sidebar rows, closed sidebar folders (one Sidebar editor, a tab
 *   each) and subagent tabs show per status: status tabs over icon toggles and a live sample; folders also pick their header.
 */
"use client";

import { useState, type ComponentType } from "react";
import {
  THREAD_DETAIL_STATUSES, ThreadDetails, type ThreadDetailHidden, type ThreadDetailId, type ThreadDetailStatus, type ThreadDetailSurface,
} from "workbench-shared/workbench/settings/thread-details";
import { WORKBENCH_SETTING_DEFINITIONS } from "../../workbench/state/workbench-settings";
import ChoicePill from "../ui/ChoicePill";
import { Tab } from "../ui/Tabs";
import SurfacePanels from "./thread-view/SurfacePanels";
import { useSettings } from "./use-settings";
import WorkbenchThreadEntryBadge, { THREAD_ROW_INDICATORS } from "./WorkbenchThreadEntryBadge";
import WorkbenchThreadListFullRowContent from "./WorkbenchThreadListFullRowContent";
import WorkbenchRelativeTime from "./WorkbenchRelativeTime";
import { ClockIcon, CompletedThreadIcon, FolderClosedIcon, NeedsAttentionThreadIcon, WorkingThreadIcon, type IconProps } from "./workbench-icons";
import type { WorkbenchSidebarFolderHeader } from "workbench-shared/workbench/settings/workbench-setting-definitions";
import { getWorkbenchThreadStatusClassName, type WorkbenchThreadStatusTone } from "./workbench-thread-status-colors";

const definition = WORKBENCH_SETTING_DEFINITIONS.threadDetailsHidden;

type Detail = { id: ThreadDetailId; name: string; Icon: ComponentType<IconProps>; className: string };

const DETAILS: readonly Detail[] = [
  ...THREAD_ROW_INDICATORS.map(({ className, Icon, id, name }) => ({ className, Icon, id, name })),
  { className: "", Icon: ClockIcon, id: "time", name: "Activity time" },
];

const STATUS_LOOKS: Record<ThreadDetailStatus, { label: string; sampleLabel: string; Icon: ComponentType<IconProps>; tone: WorkbenchThreadStatusTone }> = {
  working: { label: "Working or waiting", sampleLabel: "Working", Icon: WorkingThreadIcon, tone: "working" },
  needsAttention: { label: "Needs attention", sampleLabel: "Needs attention", Icon: NeedsAttentionThreadIcon, tone: "needs-attention-active" },
  finished: { label: "Finished", sampleLabel: "Done", Icon: CompletedThreadIcon, tone: "completed" },
};

const SURFACE_LABELS: Record<ThreadDetailSurface, string> = {
  rows: "Sidebar rows", subagentTabs: "Subagent tabs", folders: "Sidebar folders",
};
const FOLDER_HEADERS = [["row", "Like a thread"], ["heading", "Heading"]] as const;

const SAMPLE = { questionnaires: 2, draftFiles: 1, heldAgentMessages: 1, todos: 3, feedback: 1, proposals: 2, claims: 12, stash: 4 };
const MINUTE = 60_000;

/** One status's sample, drawn with the real row layout or a real subagent tab; it shows every detail that status can. */
function Sample({ heading, hidden, status, surface }: {
  heading: boolean;
  hidden: ReadonlySet<ThreadDetailId>;
  status: ThreadDetailStatus;
  surface: ThreadDetailSurface;
}) {
  const { Icon, sampleLabel, tone } = STATUS_LOOKS[status];
  const colour = getWorkbenchThreadStatusClassName(tone);
  const shown = new Set(DETAILS.map(({ id }) => id).filter(id => ThreadDetails.canShow(surface, status, id) && !hidden.has(id)));
  const count = (id: keyof typeof SAMPLE) => shown.has(id) ? SAMPLE[id] : 0;
  const badge = (
    <WorkbenchThreadEntryBadge
      claimedCount={count("claims")} draftFileCount={count("draftFiles")} feedbackCount={count("feedback")}
      hasComposerDraft={shown.has("draft")} heldAgentMessageCount={count("heldAgentMessages")} proposalCount={count("proposals")}
      questionnaireCount={count("questionnaires")} requiredTodoCount={count("todos")} stashedCount={count("stash")}
    />
  );
  if (surface === "folders") {
    const title = <span className="flex min-w-0 items-center gap-1.5"><FolderClosedIcon className="shrink-0" size={14} /><span className="truncate">Example folder</span></span>;
    return (
      <div aria-label={`${STATUS_LOOKS[status].label} sample folder`} className="w-[21rem] max-w-full rounded-xl bg-fg/4 py-1 text-[0.95rem] leading-6">
        {heading ? (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 py-1 pr-2 pl-2">
            {title}
            <span className="inline-flex items-center gap-1.5 text-[0.72rem]"><Icon className={colour} size={14} /><span className="font-numeric text-fg/muted">3</span></span>
          </div>
        ) : (
          <WorkbenchThreadListFullRowContent
            metadata={badge}
            statusIcon={<Icon className={colour} size={14} />}
            statusLabel={<span className={`truncate ${colour}`}>{sampleLabel}</span>}
            timestamp={shown.has("time")
              ? <WorkbenchRelativeTime className="font-numeric" format="short" timestampMs={Date.now() - (status === "finished" ? 42 : 5) * MINUTE} tooltip={false} />
              : <span />}
            title={title}
          />
        )}
      </div>
    );
  }
  if (surface === "subagentTabs") {
    return (
      <div className="flex">
        <Tab as="button" selected tabIndex={-1} variant="inline">
          <Icon className={colour} size={16} />
          <span>Juniper</span>
          <span className="text-[0.72rem] font-normal text-fg/muted empty:hidden">{badge}</span>
        </Tab>
      </div>
    );
  }
  return (
    <div aria-label={`${STATUS_LOOKS[status].label} sample row`} className="w-[21rem] max-w-full rounded-xl bg-fg/4 py-1 text-[0.95rem] leading-6">
      <WorkbenchThreadListFullRowContent
        metadata={badge}
        statusIcon={<Icon className={colour} size={14} />}
        statusLabel={<span className={`truncate ${colour}`}>{sampleLabel}</span>}
        timestamp={shown.has("time")
          ? <WorkbenchRelativeTime className="font-numeric" format="short" timestampMs={Date.now() - (status === "finished" ? 42 : 5) * MINUTE} tooltip={false} />
          : <span />}
        title={<span className="truncate">Example thread</span>}
      />
    </div>
  );
}

/** Status tabs in their own colours; on narrow settings the unpicked ones drop to their icons. */
function StatusTabs({ onPick, picked }: { onPick: (status: ThreadDetailStatus) => void; picked: ThreadDetailStatus }) {
  return (
    // Inline tabs pad their own text, so the row pulls back to line their icons up with the panel below.
    <div aria-label="Thread status" className="-ml-1.5 flex min-w-0 items-center gap-1" role="tablist">
      {THREAD_DETAIL_STATUSES.map(status => {
        const { Icon, label, tone } = STATUS_LOOKS[status];
        const colour = getWorkbenchThreadStatusClassName(tone);
        const selected = status === picked;
        return (
          <Tab
            aria-label={label}
            aria-selected={selected}
            as="button"
            className="text-[0.85rem]"
            key={status}
            onClick={() => onPick(status)}
            role="tab"
            selected={selected}
            underline={{ className: `${colour} border-current` }}
            variant="inline"
          >
            <span className={`inline-flex items-center gap-1.5 ${colour}`}>
              <Icon className="shrink-0" size={14} />
              <span className={selected ? "" : "@max-[30rem]/thread-details:hidden"}>{label}</span>
            </span>
          </Tab>
        );
      })}
    </div>
  );
}

/** How a closed folder's header draws: like a thread with its details, or one quiet heading line without them. */
function FolderHeaderPicker({ disabled, onError }: { disabled: boolean; onError: (message: string) => void }) {
  const settings = useSettings(null);
  const folderHeader = settings.get("sidebarFolderHeader");
  const setFolderHeader = (value: WorkbenchSidebarFolderHeader) => {
    void settings.set("sidebarFolderHeader", value).catch((error: Error) => onError(error.message));
  };
  disabled ||= settings.unavailable("sidebarFolderHeader");
  return (
    <div aria-label="Folder header" className="flex flex-wrap gap-1.5" role="radiogroup">
      {FOLDER_HEADERS.map(([id, name]) => (
        <ChoicePill aria-checked={folderHeader === id} disabled={disabled} key={id} look={{ kind: "option", size: "comfortable", idle: "outline" }}
          onClick={() => setFolderHeader(id)} role="radio" selected={folderHeader === id}>
          <span>{name}</span>
        </ChoicePill>
      ))}
    </div>
  );
}

function SurfaceEditor({ disabled, hidden, label, onChange, onError, surface }: {
  disabled: boolean;
  hidden: readonly ThreadDetailHidden[];
  /** Null when a surrounding tab row already names the display. */
  label: string | null;
  onChange: (hidden: ThreadDetailHidden[]) => void;
  onError: (message: string) => void;
  surface: ThreadDetailSurface;
}) {
  const [picked, setPicked] = useState<ThreadDetailStatus>("working");
  // Headings carry no details, so the status tabs and toggles give way to the heading's sample.
  const folderHeader = useSettings(null).get("sidebarFolderHeader");
  const heading = surface === "folders" && folderHeader === "heading";
  const name = label ?? SURFACE_LABELS[surface];
  return (
    <div className="flex w-full flex-col gap-2">
      {label ? <h4 className="m-0 text-sm font-medium text-text">{label}</h4> : null}
      {surface === "folders" ? <FolderHeaderPicker disabled={disabled} onError={onError} /> : null}
      {heading ? (
        <div className="min-w-0 rounded-[0.8rem] border border-fg-alpha/16 bg-fg/3 p-3">
          <Sample heading hidden={new Set()} status={picked} surface={surface} />
        </div>
      ) : <>
      <StatusTabs onPick={setPicked} picked={picked} />
      <SurfacePanels activeKey={picked} className="min-w-0 overflow-hidden rounded-[0.8rem] border border-fg-alpha/16 bg-fg/3">
        {THREAD_DETAIL_STATUSES.map(status => {
          const statusHidden = ThreadDetails.hiddenFor(hidden, surface, status);
          return (
            <SurfacePanels.Panel active={status === picked} className="min-h-0" key={status}>
              {/* The panel's own padding doubles as the gap between the toggles and the sample. */}
              <div className="flex flex-col items-start gap-3 p-3">
                <div aria-label={`${name}, ${STATUS_LOOKS[status].label}`} className="flex flex-wrap gap-1.5" role="group">
                  {DETAILS.filter(({ id }) => ThreadDetails.canShow(surface, status, id)).map(({ className, Icon, id, name: detailName }) => {
                    const shown = !statusHidden.has(id);
                    return (
                      <ChoicePill
                        aria-pressed={shown}
                        disabled={disabled}
                        key={id}
                        look={{ kind: "option", size: "comfortable", idle: "outline" }}
                        onClick={() => onChange(ThreadDetails.toggle(hidden, { detail: id, status, surface }))}
                        selected={shown}
                      >
                        <Icon className={shown ? className : ""} size={14} />
                        <span>{detailName}</span>
                      </ChoicePill>
                    );
                  })}
                </div>
                <Sample heading={false} hidden={statusHidden} status={status} surface={surface} />
              </div>
            </SurfacePanels.Panel>
          );
        })}
      </SurfacePanels>
      </>}
    </div>
  );
}

/** Sidebar rows and folders as one editor, a tab each; folders stay read-only until the app database can store them. */
function SidebarSurfaces({ disabled, foldersDisabled, hidden, onChange, onError }: {
  disabled: boolean;
  foldersDisabled: boolean;
  hidden: readonly ThreadDetailHidden[];
  onChange: (hidden: ThreadDetailHidden[]) => void;
  onError: (message: string) => void;
}) {
  const [surface, setSurface] = useState<"rows" | "folders">("rows");
  return (
    <div className="flex w-full flex-col gap-2">
      <h4 className="m-0 text-sm font-medium text-text">Sidebar</h4>
      <div aria-label="Sidebar display" className="-ml-1.5 flex items-center gap-1" role="tablist">
        {(["rows", "folders"] as const).map(id => (
          <Tab aria-selected={surface === id} as="button" className="text-[0.85rem]" key={id} onClick={() => setSurface(id)} role="tab"
            selected={surface === id} underline={{ className: "border-current" }} variant="inline">
            {id === "rows" ? "Threads" : "Folders"}
          </Tab>
        ))}
      </div>
      <SurfaceEditor disabled={surface === "folders" ? foldersDisabled : disabled} hidden={hidden} key={surface} label={null}
        onChange={onChange} onError={onError} surface={surface} />
    </div>
  );
}

export default function WorkbenchThreadDetailsSetting({ onError }: { onError: (message: string) => void }) {
  const settings = useSettings(null);
  const hidden = settings.get("threadDetailsHidden");
  const unavailable = settings.unavailable("threadDetailsHidden");
  const foldersUnavailable = unavailable || settings.unavailable("sidebarFolderHeader");
  const save = (next: ThreadDetailHidden[]) => { void settings.set("threadDetailsHidden", next).catch((error: Error) => onError(error.message)); };
  return (
    <section className="@container/thread-details flex min-w-0 flex-col items-start gap-4 py-3">
      <div className="flex flex-col gap-0.5">
        <h3 className="m-0 text-sm font-semibold text-text">{definition.label}</h3>
        <p className="m-0 text-detail text-fg/muted">{definition.description}</p>
      </div>
      <SidebarSurfaces disabled={unavailable} foldersDisabled={foldersUnavailable} hidden={hidden} onChange={save} onError={onError} />
      <SurfaceEditor disabled={unavailable} hidden={hidden} label={SURFACE_LABELS.subagentTabs} onChange={save} onError={onError} surface="subagentTabs" />
      {foldersUnavailable ?<p className="m-0 w-full text-xs text-fg/muted">Available after the app database is reloaded.</p> : null}
    </section>
  );
}
