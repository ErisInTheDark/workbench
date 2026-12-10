/*
 * Exports:
 * - VisBrowsePort: run a Browse script or stop a session as a vis session's thread.
 * - VisBrowseTarget: a live vis session, its thread and the render revision to show.
 * - VisDocumentTarget: a throwaway document, such as a skill component preview, with no session behind it.
 * - VisGradeOutcome: what a live vis graded about itself after a screenshot.
 * - default WorkbenchVisBrowse: own each vis session's headless Browse session: keep its page framing the session's
 *   served render in the card's sandbox, open it, return a snapshot or whole-height screenshot of it once it settles
 *   (optionally under a VisCheckView) with the page's own grade for plain screenshots, and stop it with the vis.
 *   Throwaway documents get a standalone page instead.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "workbench-shared/schema";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchBrowseAgentScriptInlineRequest, WorkbenchBrowseCommandResponse } from "workbench-shared/types";
import { formatVisScreenshotResult, type VisCheckView, type VisColorScheme } from "workbench-shared/workbench/vis/vis-contract";
import {
  frameVisDocument, hostVisFrame, VIS_FRAME_MAX_HEIGHT, VIS_FRAME_SETTLE_LIMIT_MS, VIS_HOST_GRADE_GLOBAL, VIS_HOST_SETTLED_GLOBAL, type VisFrameSettle,
} from "workbench-shared/workbench/vis/vis-frame";
import { VisGradeReportSchema, type VisGradeReport } from "workbench-shared/workbench/vis/vis-grade";
import { daemonVisPath, VIS_AUDIENCE_PARAM, VIS_CHECK_PARAM, VIS_REVISION_PARAM } from "workbench-shared/workbench/vis/vis-url";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";

export interface VisBrowsePort {
  execute(request: WorkbenchBrowseAgentScriptInlineRequest, signal?: AbortSignal): Promise<Response>;
  stop(request: { session: string; threadId: string; cwd: string }): Promise<void>;
}

interface BrowseOwner {
  sessionId: string;
  threadId: string;
  cwd: string;
  path: string;
  signal?: AbortSignal;
}

export interface VisBrowseTarget extends BrowseOwner {
  /** Changes with every render, so the page loads the latest one. */
  revision: number;
}

export interface VisDocumentTarget extends BrowseOwner {
  document: string;
}

/** What a page graded about itself: its report, or none with why when known. */
export interface VisGradeOutcome {
  report: VisGradeReport | null;
  error: string | null;
}

/**
 * The card frame at its widest, so layouts break where the user sees them break: the 56rem thread column, less the
 * status panel's 1px borders and the card's 0.75rem side padding.
 */
const FRAME_WIDTH = 870;
const VIEWPORT = `viewport ${FRAME_WIDTH} ${FRAME_WIDTH}`;

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export default class WorkbenchVisBrowse {
  readonly #directory: string;
  readonly #port: VisBrowsePort;
  readonly #visOrigin: () => string | null;
  readonly #log: ProcessLogPort;
  /** Each session's page writes and removal, in order, so an older render never lands over a newer one or after the end. */
  readonly #pageWrites = new Map<string, Promise<void>>();

  constructor(options: { directory: string; port: VisBrowsePort; visOrigin(): string | null; log: ProcessLogPort }) {
    this.#directory = options.directory;
    this.#port = options.port;
    this.#visOrigin = options.visOrigin;
    this.#log = options.log;
  }

  static sessionName(sessionId: string) {
    return `vis-${sessionId.slice(0, 8)}`;
  }

  static async checkStopResponse(response: Response) {
    const parsed = conformToZodSchema(z.object({
      error: z.string().optional(),
      stopped: z.boolean().optional(),
      result: z.object({ ok: z.boolean(), error: z.string().optional() }).nullable().optional(),
    }), await response.json());
    if (!response.ok || !parsed.success || !parsed.data.stopped || !parsed.data.result?.ok) {
      throw new Error(parsed.success
        ? parsed.data.result?.error ?? parsed.data.error ?? `Browse stop failed with status ${response.status}.`
        : `Browse stop failed with status ${response.status}.`);
    }
  }

  /** Opens the render ahead of the first check; checks reopen it anyway, so failing here only costs a warning. */
  async open(target: VisBrowseTarget) {
    try {
      await this.#load(target, this.#hostPage(target), `Opening vis of ${target.path}`);
    } catch (error) {
      this.#log({ source: "VIS", subject: `browser ${target.path} open`, status: "failed", error });
    }
  }

  /** Points the page at a newer render without navigating, so a `reload` in the session shows what the card shows. */
  async refresh(target: VisBrowseTarget) {
    try {
      await this.#writePage(target.sessionId, this.#hostPage(target));
    } catch (error) {
      this.#log({ source: "VIS", subject: `browser page ${target.path} refresh`, status: "failed", error });
    }
  }

  /**
   * Reopens the current render each time, since the page may have re-rendered since the last check, and captures it
   * once it settles, so a page still booting is never mistaken for the result. `view` changes only this check's page.
   * Screenshots of the user's own picks then ask the page to grade itself; other checks never do.
   */
  async inspect(target: VisBrowseTarget, kind: "snapshot" | "screenshot", view: VisCheckView = {}): Promise<{ output: string; grade: VisGradeOutcome | null }> {
    const output = await this.#check(target, this.#hostPage(target, view), kind, true, view.colorScheme);
    const graded = kind === "screenshot" && !Object.keys(view.controls ?? {}).length;
    // A failed grade must not cost the screenshot already taken.
    return { output, grade: graded ? await this.#grade(target).catch((error: unknown) => ({ report: null, error: message(error) })) : null };
  }

  /** Screenshots a document on a standalone page, with no network and no session to serve it. */
  async inspectDocument(target: VisDocumentTarget) {
    return await this.#check(target, frameVisDocument(target.document, {}, { audience: "agent" }), "screenshot", false);
  }

  async end(target: Pick<BrowseOwner, "sessionId" | "threadId" | "cwd">, options: { strict?: boolean } = {}) {
    const failures: Error[] = [];
    try {
      await this.#port.stop({ session: WorkbenchVisBrowse.sessionName(target.sessionId), threadId: target.threadId, cwd: target.cwd });
    } catch (error) {
      this.#log({ source: "VIS", subject: `browser ${WorkbenchVisBrowse.sessionName(target.sessionId)} stop`, status: "failed", error });
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
    try {
      await this.#queuePage(target.sessionId, () => rm(this.#page(target.sessionId), { force: true }));
    } catch (error) {
      this.#log({ source: "VIS", subject: `browser page ${target.sessionId} removal`, status: "failed", error });
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
    this.#pageWrites.delete(target.sessionId);
    if (options.strict && failures.length) throw new AggregateError(failures, "Vis browser cleanup failed.");
  }

  #hostPage(target: VisBrowseTarget, view: VisCheckView = {}) {
    const origin = this.#visOrigin();
    if (!origin) throw new Error("Vis browser checks are unavailable until the daemon's vis listener is up.");
    const url = new URL(daemonVisPath(target.sessionId, "live"), origin);
    url.searchParams.set(VIS_AUDIENCE_PARAM, view.asUser ? "user" : "agent");
    url.searchParams.set(VIS_CHECK_PARAM, "1");
    url.searchParams.set(VIS_REVISION_PARAM, String(target.revision));
    return hostVisFrame(url.href, view.controls);
  }

  /**
   * The check runs as its own one-line script: a script's output joins every line's JSON, so only a single line parses
   * as one value.
   */
  async #check(target: BrowseOwner, html: string, kind: "snapshot" | "screenshot", framed: boolean, colorScheme?: VisColorScheme) {
    const verb = kind === "snapshot" ? "Snapshotting" : "Screenshotting";
    await this.#load(target, html, `${verb} vis of ${target.path}`, colorScheme);
    const settled = framed ? await this.#settle(target) : null;
    const notes = [
      settled?.result === "busy" ? `The page was still changing after ${VIS_FRAME_SETTLE_LIMIT_MS / 1_000}s; this capture may be mid-update.\n` : "",
      settled && settled.height >= VIS_FRAME_MAX_HEIGHT
        ? `The page is taller than the ${VIS_FRAME_MAX_HEIGHT}px frame; only its top ${VIS_FRAME_MAX_HEIGHT}px shows, for you and the user. Split it into shorter files or tabs.\n`
        : "",
    ].join("");
    if (kind === "snapshot") {
      const stdout = await this.#script(target, "snapshot --compact", `${verb} vis of ${target.path}`);
      const result = conformToZodSchema(z.object({ tree: z.string() }), JSON.parse(stdout));
      if (!result.success || result.discardedPaths.length || result.repairedPaths.length) {
        throw new Error("Browse returned a snapshot without an accessibility tree.");
      }
      return `${result.data.tree}\n${notes}`;
    }
    // Chromium leaves a cross-origin frame unpainted below the viewport during full-page capture, so the viewport grows
    // to hold the whole frame and a plain capture takes it.
    if (settled) await this.#script(target, `viewport ${FRAME_WIDTH} ${Math.max(FRAME_WIDTH, settled.height)}`, `Sizing vis of ${target.path}`);
    const stdout = await this.#script(target, settled ? "screenshot" : "screenshot --full-page", `${verb} vis of ${target.path}`);
    const result = conformToZodSchema(z.object({ assetUrl: z.string().min(1) }), JSON.parse(stdout));
    if (!result.success || result.discardedPaths.length || result.repairedPaths.length) {
      throw new Error("Browse screenshot did not return an image.");
    }
    return `${formatVisScreenshotResult(target.path, result.data.assetUrl)}${notes}`;
  }

  /**
   * Waits on the check page's own report of its frame going quiet (the page gives up by itself at the limit), then
   * measures the frame, which by then holds the content height the page reported.
   */
  async #settle(target: BrowseOwner): Promise<{ result: VisFrameSettle; height: number }> {
    const script = `\`\`\`js\nconst settled = await window.${VIS_HOST_SETTLED_GLOBAL};\n`
      + `return { settled, height: Math.ceil(document.querySelector("iframe").getBoundingClientRect().height) };\n\`\`\``;
    const stdout = await this.#script(target, script, `Waiting for vis of ${target.path} to settle`);
    const schema = z.object({ result: z.object({ settled: z.enum(["quiet", "busy"]), height: z.number().int().nonnegative() }) });
    const result = conformToZodSchema(schema, JSON.parse(stdout));
    if (!result.success || result.discardedPaths.length || result.repairedPaths.length) {
      throw new Error("The vis check page never said whether it settled.");
    }
    return { result: result.data.result.settled, height: result.data.result.height };
  }

  /** The check page relays the frame's own grade; a page that never answers counts as reporting none. */
  async #grade(target: BrowseOwner): Promise<VisGradeOutcome> {
    const script = `\`\`\`js\nreturn await window.${VIS_HOST_GRADE_GLOBAL}();\n\`\`\``;
    const stdout = await this.#script(target, script, `Grading vis of ${target.path}`);
    const answer = conformToZodSchema(z.object({
      result: z.object({ report: z.unknown(), error: z.string().nullable() }).nullable(),
    }), JSON.parse(stdout));
    if (!answer.success) return { report: null, error: "The check page returned an unreadable grade." };
    const result = answer.data.result;
    if (!result || result.report === null) return { report: null, error: result?.error ?? null };
    const report = VisGradeReportSchema.safeParse(result.report);
    return report.success ? { report: report.data, error: null } : { report: null, error: "The page's grade did not match the report shape." };
  }

  #page(sessionId: string) {
    return path.join(this.#directory, `${sessionId}.html`);
  }

  #queuePage(sessionId: string, write: () => Promise<void>) {
    const queued = (this.#pageWrites.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(write);
    this.#pageWrites.set(sessionId, queued);
    return queued;
  }

  #writePage(sessionId: string, html: string) {
    return this.#queuePage(sessionId, async () => {
      await mkdir(this.#directory, { recursive: true });
      await writeFile(this.#page(sessionId), html);
    });
  }

  /**
   * Writes the page and opens it at the card's width, in the asked colour scheme; the session keeps emulation between
   * scripts, so every load sets it, clearing an earlier check's.
   */
  async #load(target: BrowseOwner, html: string, summary: string, colorScheme?: VisColorScheme) {
    await this.#writePage(target.sessionId, html);
    const script = `open ${pathToFileURL(this.#page(target.sessionId)).href} --headless\n${VIEWPORT}\nemulate color-scheme ${colorScheme ?? "clear"}`;
    await this.#script(target, script, summary);
  }

  /** Script requests answer with one command response; failures carry `error`. */
  async #script(target: BrowseOwner, script: string, summary: string) {
    const response = await this.#port.execute({
      cwd: target.cwd,
      threadId: target.threadId,
      session: WorkbenchVisBrowse.sessionName(target.sessionId),
      mode: "headless",
      // The agent checks its own work; the user sees the vis itself, not these screenshots.
      hiddenScreenshots: true,
      stopOnError: true,
      summary,
      script,
    }, target.signal);
    const body = await response.json() as Partial<WorkbenchBrowseCommandResponse>;
    if (!response.ok || !body.ok) throw new Error(body.error || body.stderr || `Browse failed with status ${response.status}.`);
    return body.stdout ?? "";
  }
}
