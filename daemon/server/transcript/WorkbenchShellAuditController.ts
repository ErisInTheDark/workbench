/*
 * Exports:
 * - ShellAuditChildren: a parent's selected children, grouped by the daemon holding their transcripts.
 * - default WorkbenchShellAuditController: answer `shell_audit` for the caller's own thread, its subagents on any daemon or its
 *   whole project, reading this daemon's transcripts directly and other daemons' through their children's daemons.
 */
import { z } from "workbench-shared/schema";
import { logProcess } from "workbench-shared/process/process-log";
import type { DaemonId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { RemoteCommandAuditQuery, RemoteCommandAuditResult } from "workbench-shared/workbench/network/network-remote-calls";
import type { CommandAuditSelection } from "../database/history/WorkbenchCommandAuditRepository";
import { readShellAudit, renderShellAudit, ShellAuditInputSchema, type ShellAuditSource } from "./shell-audit";

export interface ShellAuditChildren {
  local: Array<{ threadId: WorkbenchThreadId; name: string }>;
  remote: Array<{ daemonId: DaemonId; hostname: string; children: Array<{ threadId: WorkbenchThreadId; name: string }> }>;
}

interface Options {
  resolveCaller(threadId: string, cwd: string): Promise<{ threadId: WorkbenchThreadId; projectId: ProjectId }>;
  readLocal(selection: CommandAuditSelection, query: RemoteCommandAuditQuery): Promise<RemoteCommandAuditResult>;
  /** The caller's children, every one when `names` is absent; unknown names fail. */
  children(caller: { threadId: WorkbenchThreadId; cwd: string }, names: readonly string[] | undefined): Promise<ShellAuditChildren>;
  readRemote(caller: { threadId: WorkbenchThreadId; cwd: string }, daemonId: DaemonId, threadIds: readonly WorkbenchThreadId[],
    query: RemoteCommandAuditQuery, signal: AbortSignal): Promise<RemoteCommandAuditResult>;
  now?(): number;
  /** Milliseconds to add to UTC for this daemon's local time. */
  zoneOffsetMs?(): number;
}

const CallerSchema = z.object({ cwd: z.string().min(1).max(4096), callerThreadId: z.string().min(1).max(4096) });

export default class WorkbenchShellAuditController {
  constructor(private readonly options: Options) {}

  async execute(body: object, signal: AbortSignal) {
    const { cwd: _cwd, callerThreadId: _caller, ...rest } = body as Record<string, unknown>;
    const caller = CallerSchema.safeParse(body);
    const parsed = ShellAuditInputSchema.safeParse(rest);
    const issues = [...caller.success ? [] : caller.error.issues, ...parsed.success ? [] : parsed.error.issues];
    if (!caller.success || !parsed.success) return new Response(issues.map(issue => issue.message).join("\n").slice(0, 2000), { status: 400 });
    const { cwd, callerThreadId } = caller.data;
    const input = parsed.data;
    const headers = { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" };
    try {
      const resolved = await this.options.resolveCaller(callerThreadId, cwd);
      signal.throwIfAborted();
      const local = (selection: CommandAuditSelection): ShellAuditSource => ({
        key: "local", label: "this daemon", read: query => this.options.readLocal(selection, query),
      });
      let sources: ShellAuditSource[];
      let labelOf: ((row: { threadId: WorkbenchThreadId; title: string }) => string) | undefined;
      if (input.scope === "thread") sources = [local({ threadIds: [resolved.threadId] })];
      else if (input.scope === "project") {
        sources = [local({ projectId: resolved.projectId })];
        labelOf = row => row.title || row.threadId;
      } else {
        const parent = { threadId: resolved.threadId, cwd };
        const children = await this.options.children(parent, input.names);
        const names = new Map([...children.local, ...children.remote.flatMap(group => group.children)].map(child => [child.threadId, child.name]));
        sources = [
          ...children.local.length ? [local({ threadIds: children.local.map(child => child.threadId) })] : [],
          ...children.remote.map(group => ({
            key: group.daemonId, label: group.hostname,
            read: (query: RemoteCommandAuditQuery) => this.options.readRemote(
              parent, group.daemonId, group.children.map(child => child.threadId), query, signal),
          })),
        ];
        labelOf = row => names.get(row.threadId) ?? row.threadId;
      }
      const zoneOffsetMs = this.options.zoneOffsetMs?.() ?? -new Date().getTimezoneOffset() * 60_000;
      const page = await readShellAudit(input, sources, { now: this.options.now?.() ?? Date.now(), zoneOffsetMs });
      signal.throwIfAborted();
      return new Response(`${renderShellAudit(input, page, { zoneOffsetMs, ...labelOf ? { labelOf } : {} })}\n`, { headers });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const message = error instanceof Error ? error.message : String(error);
      logProcess({ source: "TRANSCRIPT", subject: "shell audit", status: "failed", error: message.slice(0, 500) });
      return new Response(`${message.slice(0, 2000)}\n`, { status: 400, headers });
    }
  }
}
