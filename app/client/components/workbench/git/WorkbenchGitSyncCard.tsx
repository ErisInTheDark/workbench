/*
 * Exports:
 * - default WorkbenchGitSyncCard: a folder's sync card: branch menu, a Copy to device entry, then its upstream and every
 *   other connected folder of its project as remotes, each with its one next step (Pull while it holds commits this
 *   folder lacks, else a fast-forward Push once nothing anywhere waits to be pulled, or a force Push over rewritten copies,
 *   revealed by Shift or offered by the row's right-click or hold menu) and the threads mirroring between them, with
 *   ask-agent prompts for blocked transfers. Rows, steps and outcomes animate as they change.
 * - WorkbenchGitAskAgent: hands a blocked transfer's prompt to a new agent draft in the folder's project.
 */
"use client";
import type { PresentationDraftReference } from "workbench-shared/state/workbench-presentation-state";
import { WorkspaceGitPeers, type GitPeerPullMode, type GitPeerStatus } from "workbench-shared/workbench/git/git-peer-contracts";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useGitPeerState, type WorkbenchGitPeerOutcome, type WorkbenchGitUpstreamOutcome } from "../../../workbench/git/WorkbenchGitPeerState";
import Keybind from "../../ui/Keybind";
import PrimaryButton from "../../ui/PrimaryButton";
import StateTooltip from "../../ui/StateTooltip";
import { tooltip } from "../../ui/tooltip-attributes";
import { displayFolderPath } from "../new-project/folder-picker-state";
import ContextMenuCapability from "../ContextMenuCapability";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import { useWorkbenchClientController } from "../workbench-client-context";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import { ArrowUpIcon, BotIcon, CopyIcon, GitFastForwardIcon, GitMergeIcon, GitRebaseIcon, TriangleAlertIcon } from "../workbench-icons";
import { useWorkbenchWorkspace } from "../WorkbenchWorkspaceContext";
import WorkbenchGitBranchMenu from "./WorkbenchGitBranchMenu";
import WorkbenchGitCopyMenu from "./WorkbenchGitCopyMenu";
import WorkbenchGitPeerTransferButton from "./WorkbenchGitPeerTransferButton";
import WorkbenchGitSyncButton from "./WorkbenchGitSyncButton";
import TickText from "../../ui/TickText";
import { swapMotionClassName } from "../../../tailwind/enter-motion-classes";
import useSidebarMotion from "../sidebar/use-sidebar-motion";

const REWRITTEN_TOOLTIP = <StateTooltip
  states={[{ icon: <TriangleAlertIcon className="text-attention" size={14} />, label: "History rewritten here" }]}
  hint={<><Keybind keys={["Shift"]} /> force pushes</>}
/>;

const SYNC_ROW = "flex min-h-8 items-center gap-2 px-1 text-[0.84rem] leading-5";
const BUTTON = "!shrink-0 [&>span:first-of-type]:!inset-[3px]";
const COPY_TRIGGER = "shrink-0 gap-1 rounded-full bg-fg/8 px-2 py-0.5 text-[0.76rem] text-fg/muted enabled:hover:bg-fg/12 enabled:hover:text-text";
export type WorkbenchGitAskAgent = (projectId: string, references: readonly PresentationDraftReference[]) => void;

function conflictText(conflicts: readonly string[]) {
  return conflicts.length ? `\n\nConflicting files:\n\n${conflicts.map(file => `- \`${file}\``).join("\n")}` : "";
}

function blockedPrompt(outcome: WorkbenchGitPeerOutcome, branch: string | null) {
  const remote = `${outcome.peer.hostname} (\`${outcome.peer.rootPath}\`)`;
  const direction = outcome.action === "pull" ? `Pulling \`${branch ?? "the branch"}\` from ${remote} using ${outcome.mode}`
    : `Pushing \`${branch ?? "the branch"}\` to ${remote}`;
  const affected = outcome.action === "pull" ? "this folder" : remote;
  return `${direction} needs attention: ${outcome.reason}${conflictText(outcome.conflicts)}\n\nOther folders are remotes: a pull changes only this folder, and a push only fast-forwards ${remote}. Affected: ${affected}; completion state: ${outcome.progress}. Preserve local work on both sides and never rewrite published commits. \`wb git integrate --help\` lists the integration steps.`;
}

function upstreamBlockedPrompt(outcome: WorkbenchGitUpstreamOutcome, branch: string | null, upstream: string) {
  const mode = outcome.mode === "fastForward" ? "fast-forward" : outcome.mode ?? "the default mode";
  return `Pulling \`${upstream}\` into \`${branch ?? "the branch"}\` using ${mode} needs attention: ${outcome.reason}${conflictText(outcome.conflicts)}\n\nInspect the branch and \`${upstream}\` before integrating; preserve local work and never rewrite published commits. \`wb git integrate --help\` lists the integration steps.`;
}

function ConflictList({ paths }: { paths: readonly string[] }) {
  return <div className="max-w-80 space-y-1">
    <div className="font-medium">Conflicting files</div>
    {paths.map(path => <div key={path} className="break-all">{path}</div>)}
  </div>;
}

function UpstreamPullTooltip({ mode, upstream, remote, unavailable }: {
  mode: GitPeerPullMode; upstream: string; remote: string; unavailable: string | null;
}) {
  const Icon = mode === "fastForward" ? GitFastForwardIcon : mode === "merge" ? GitMergeIcon : GitRebaseIcon;
  return <div className="max-w-80">
    <div className="flex items-center gap-2 font-medium">
      <Icon size={16} />
      <span className="min-w-0 break-all">{mode === "fastForward" ? "Fast-forward" : mode === "merge" ? "Merge" : "Rebase"} from {upstream}</span>
    </div>
    <p className="m-0 mt-1 text-fg/muted">{unavailable ?? `Fetches ${remote} first.`}</p>
  </div>;
}

/** Why a reachable peer cannot sync, shown on its label; null while it can. */
function peerProblem(peer: GitPeerStatus) {
  if (peer.state === "unsupported") return `Update Workbench on ${peer.hostname} to sync`;
  if (peer.state === "failed") return `Can't read ${peer.hostname}${peer.failure ? `: ${peer.failure}` : ""}`;
  return null;
}

/** Threads mirroring between this folder and the peer, short for the row and in full for its tooltip; null when none. */
function mirrorSummary(peer: GitPeerStatus) {
  const outbound = peer.mirrors?.outbound ?? 0;
  const inbound = peer.mirrors?.inbound ?? 0;
  if (!outbound && !inbound) return null;
  const threads = (count: number) => `${count} thread${count === 1 ? "" : "s"}`;
  const short = outbound && inbound ? `Mirrors ${outbound} out, ${inbound} in` : outbound ? `Mirroring ${outbound}` : `${inbound} mirrored here`;
  const full = [
    outbound ? `${threads(outbound)} here mirror their claimed files into ${peer.hostname}.` : null,
    inbound ? `${threads(inbound)} on ${peer.hostname} hold their claimed files here; this folder's threads cannot claim them.` : null,
  ].filter(Boolean).join(" ");
  return { short, full };
}

export default function WorkbenchGitSyncCard({ location, onAskAgent, openGit, onCopy }: {
  location: ProjectLocationReference;
  onAskAgent: WorkbenchGitAskAgent;
  openGit: (folder: ProjectLocationReference) => void;
  /** Opens a new project tab copying this folder onto the device of that hostname. */
  onCopy: (device: string) => void;
}) {
  const { state, snapshot } = useGitPeerState(useWorkbenchWorkspace(), location);
  const client = useWorkbenchClientController();
  const shiftHeld = useNonTextInputShiftKey();
  const motion = useSidebarMotion();
  const data = snapshot.data;
  if (!state || !data) return null;
  const upstream = data.upstream ?? null;
  const waiting = WorkspaceGitPeers.pullFirst(data);
  const remote = upstream?.name.split("/")[0] ?? "upstream";
  const pushing = snapshot.upstreamBusy?.action === "push";
  const pulling = snapshot.upstreamBusy?.action === "pull";
  const upstreamOutcome = snapshot.upstreamOutcome;
  const folderAt = (worktree: string) => {
    const key = worktree.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
    return client.mounted?.projectNavigator.folderOptions().find(folder => folder.target.daemonId === location.daemonId
      && folder.rootPath.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase() === key)?.target ?? null;
  };
  const label = (text: string, detail: string, tone: string) => (
    <span className={`min-w-0 flex-1 truncate ${tone}`} {...tooltip(<span className="break-all">{detail}</span>, { interactive: true, placement: "right" })}>
      {text}
    </span>
  );
  const conflictTooltip = (paths: readonly string[]) => tooltip(paths.length ? <ConflictList paths={paths} /> : null, { interactive: true, placement: "right" });
  const outcomeRow = (outcome: WorkbenchGitPeerOutcome) => <div className={`${SYNC_ROW} flex-wrap`} {...motion.motionKey("sync:outcome")}>
    <span className="min-w-0 flex-1 text-[0.8rem] text-text" role="status" {...conflictTooltip(outcome.conflicts)}>{outcome.reason}</span>
    {outcome.progress !== "complete" ? <PrimaryButton className={BUTTON} shape="compact" tone="attention"
      onClick={() => onAskAgent(location.projectId, [{ kind: "updateIssue", text: blockedPrompt(outcome, data.branch) }])}>
      <BotIcon className="mr-1" size={14} />Ask agent
    </PrimaryButton> : null}
  </div>;
  // Disconnected devices stay out of view, as everywhere in Workbench.
  const peers = data.peers.filter(peer => peer.state !== "offline");
  return (
    <div ref={motion.container} className="relative mb-2 space-y-1 rounded-[0.9rem] border border-fg-alpha/16 bg-fg/3 p-2">
      <div ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute! inset-0 m-0! z-20" />
      <div className="flex min-w-0 items-start gap-2 px-1 text-[0.8rem] text-fg/muted" {...motion.motionKey("sync:branch")}>
        <div className="min-w-0 flex-1">
          <WorkbenchGitBranchMenu location={location} current={data.branch}
            openFolder={worktree => { const folder = folderAt(worktree); if (folder) openGit(folder); }}
            openWorktree={openGit} />
        </div>
        <WorkbenchGitCopyMenu location={location} onCopy={onCopy} align="end" triggerClassName={COPY_TRIGGER}>
          <CopyIcon size={12} className="shrink-0" />Copy to
        </WorkbenchGitCopyMenu>
      </div>
      {upstream ? <div className={SYNC_ROW} {...motion.motionKey("sync:upstream")}>
        {label(remote, upstream.name, "text-text")}
        {upstream.behind || pulling ? <WorkbenchGitSyncButton key="pull" className={`${BUTTON} ${swapMotionClassName}`} location={location}
          menuId={`git-upstream-pull-${location.daemonId}-${location.projectId}`}
          fastForward={upstream.ahead === 0} busyMode={pulling ? snapshot.upstreamBusy?.mode ?? null : null}
          disabled={snapshot.upstreamBusy !== null} onTransfer={mode => void state.pull(mode)}
          tooltip={(mode, unavailable) => <UpstreamPullTooltip mode={mode} upstream={upstream.name} remote={remote} unavailable={unavailable} />} />
          : upstream.ahead && !waiting || pushing ? <PrimaryButton key="push" className={`${BUTTON} ${swapMotionClassName}`}
            disabled={snapshot.upstreamBusy !== null} onClick={() => void state.push()} pendingHalo={pushing} shape="compact">
            <ArrowUpIcon className="mr-1" size={14} />Push {upstream.ahead ? <TickText className="ml-1" text={String(upstream.ahead)} /> : null}
          </PrimaryButton> : null}
      </div> : null}
      {upstreamOutcome ? (
        <div className={`${SYNC_ROW} flex-wrap`} {...motion.motionKey("sync:upstream-outcome")}>
          <span className={`
            min-w-0 flex-1 text-[0.8rem] leading-4
            ${upstreamOutcome.kind === "failed" ? "text-danger" : "text-text"}
          `} role="status" {...conflictTooltip(upstreamOutcome.conflicts)}>{upstreamOutcome.reason}</span>
          {upstreamOutcome.kind === "blocked" && upstream ? <PrimaryButton className={BUTTON} shape="compact" tone="attention"
            onClick={() => onAskAgent(location.projectId, [{ kind: "updateIssue", text: upstreamBlockedPrompt(upstreamOutcome, data.branch, upstream.name) }])}>
            <BotIcon className="mr-1" size={14} />Ask agent
          </PrimaryButton> : null}
        </div>
      ) : null}
      {peers.map(peer => {
        const key = `${peer.daemonId}/${peer.projectId}`;
        const problem = peerProblem(peer);
        const busy = snapshot.busy?.peerKey === key ? snapshot.busy.action : null;
        // Only rewritten copies separate this folder from the peer, so only a force push (revealed by Shift) moves it.
        const force = peer.behind === 0 && peer.replaced > 0;
        const action = busy ?? (peer.state !== "current" ? null
          : peer.behind ? "pull"
          : waiting ? null
          : force ? shiftHeld ? "push" : null
          : peer.ahead ? "push" : null);
        const mirrors = mirrorSummary(peer);
        // Shift reveals the force push on a keyboard; the row's right-click or hold menu offers it to touch too.
        const forceMenu: WorkbenchContextMenuDefinition | null = force && peer.state === "current" && !waiting && snapshot.busy === null ? {
          id: `git-peer-force:${key}`,
          label: `Push to ${peer.hostname}`,
          items: [{ id: "force-push", icon: <ArrowUpIcon size={16} />, label: `Force push ${peer.ahead || ""}`.trim(), tone: "danger",
            onSelect: () => { void state.transfer(peer, { action: "push", force: true }); } }],
        } : null;
        return <ContextMenuCapability key={key} menu={forceMenu}><div className={SYNC_ROW} {...motion.motionKey(`sync:peer:${key}`)}>
          {label(`${peer.hostname}:${displayFolderPath(peer.rootPath)}`, problem ?? `${peer.hostname}:${peer.rootPath}`, "text-fg/muted")}
          {mirrors ? (
            <span className="shrink-0 text-[0.75rem] text-fg/muted" aria-label={mirrors.full} {...tooltip(mirrors.full, { placement: "right" })}>
              {mirrors.short}
            </span>
          ) : null}
          {force && peer.state === "current" ? (
            <span className={`inline-flex shrink-0 text-attention ${swapMotionClassName}`} aria-label="Rewritten history"
              {...tooltip(REWRITTEN_TOOLTIP, { placement: "right" })}>
              <TriangleAlertIcon size={14} />
            </span>
          ) : null}
          {action ? <WorkbenchGitPeerTransferButton key={action} className={`${BUTTON} ${swapMotionClassName}`} location={location}
            peer={peer} action={action} force={action === "push" && force} /> : null}
        </div></ContextMenuCapability>;
      })}
      {snapshot.outcome ? outcomeRow(snapshot.outcome) : null}
    </div>
  );
}
