/*
 * Exports:
 * - VisBrowsePort: run a Browse script or stop a session as a vis session's thread.
 * - VisCheckFilesPort: the scratch folder and stored images a check saves each sheet frame from.
 * - VisBrowseTarget: a live vis session, its thread and the render revision to show.
 * - VisDocumentTarget: a throwaway document, such as a skill component preview, with no session behind it.
 * - VisGradeOutcome: what a live vis graded about itself after a screenshot.
 * - default WorkbenchVisBrowse: own each vis session's headless Browse session: keep its page framing the session's
 *   served render in the card's sandbox, open it, return a snapshot of it once it settles, or screenshots: one sheet per
 *   story and colour scheme showing its preview under every option and state it asks, each frame also saved alone in the
 *   thread's scratch folder (a whole-page image for pages without Stories),
 *   optionally under a VisCheckView, with the page's own grade for checks of the user's picks and the problems it reports
 *   about itself; read the full page's report (`present`) so a read can drop state it no longer uses; and stop it with the vis.
 *   Throwaway documents get a standalone page instead.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "workbench-shared/schema";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchBrowseAgentScriptInlineRequest, WorkbenchBrowseCommandResponse } from "workbench-shared/types";
import {
  formatVisPageErrors, formatVisScreenshotResult, formatVisSheetResult, visBrowseSessionName, visCheckFrameFiles, type VisCheckView, type VisColorScheme,
} from "workbench-shared/workbench/vis/vis-contract";
import {
  frameVisDocument, hostVisFrame, hostVisSheet, VIS_FRAME_LAYOUT_LIMIT_MS, VIS_FRAME_MAX_HEIGHT, VIS_FRAME_SETTLE_LIMIT_MS, VIS_HOST_GRADE_GLOBAL,
  VIS_HOST_LAYOUT_GLOBAL, VIS_HOST_SETTLED_GLOBAL, VIS_SHEET_FRAME_ATTRIBUTE, visSheetViewport, type VisFrameSettle,
} from "workbench-shared/workbench/vis/vis-frame";
import { VisGradeReportSchema, type VisGradeReport } from "workbench-shared/workbench/vis/vis-grade";
import { VisPageSchema, visSheets, type VisPage, type VisSheet } from "workbench-shared/workbench/vis/vis-sheet";
import { daemonVisPath, VIS_AUDIENCE_PARAM, VIS_CHECK_PARAM, VIS_FOCUS_PARAM, VIS_REVISION_PARAM } from "workbench-shared/workbench/vis/vis-url";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";

export interface VisBrowsePort {
  execute(request: WorkbenchBrowseAgentScriptInlineRequest, signal?: AbortSignal): Promise<Response>;
  stop(request: { session: string; threadId: string; cwd: string }): Promise<void>;
}

/** Where a check saves each sheet frame alone: the checking thread's scratch folder, and the stored image's bytes. */
export interface VisCheckFilesPort {
  scratchFolder(threadId: string): Promise<string>;
  readImage(threadId: string, assetUrl: string): Promise<Uint8Array | null>;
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

/** The colour scheme and viewport a load or capture states; the session keeps both between scripts. */
function sized(width: number, height: number, colorScheme: VisColorScheme | undefined) {
  return `emulate color-scheme ${colorScheme ?? "clear"}\nviewport ${width} ${height}`;
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export default class WorkbenchVisBrowse {
  readonly #directory: string;
  readonly #port: VisBrowsePort;
  readonly #visOrigin: () => string | null;
  readonly #log: ProcessLogPort;
  readonly #files: VisCheckFilesPort;
  /** Each session's page writes and removal, in order, so an older render never lands over a newer one or after the end. */
  readonly #pageWrites = new Map<string, Promise<void>>();

  constructor(options: { directory: string; port: VisBrowsePort; visOrigin: () => string | null; files: VisCheckFilesPort; log: ProcessLogPort }) {
    this.#directory = options.directory;
    this.#port = options.port;
    this.#visOrigin = options.visOrigin;
    this.#files = options.files;
    this.#log = options.log;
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
   * Screenshots of the user's own picks then ask the page to grade itself; other checks never do. A screenshot of a
   * page with Stories captures one sheet per story and colour scheme (see visSheets); a page without any, the whole page.
   */
  async inspect(target: VisBrowseTarget, kind: "snapshot" | "screenshot", view: VisCheckView = {}): Promise<{ output: string; grade: VisGradeOutcome | null }> {
    const verb = kind === "snapshot" ? "Snapshotting" : "Screenshotting";
    await this.#load(target, this.#hostPage(target, view), `${verb} vis of ${target.path}`, view.colorScheme);
    const settled = await this.#settle(target);
    const page = await this.#report(target);
    const errors = formatVisPageErrors(page.errors);
    if (kind === "snapshot") return { output: `${await this.#capture(target, kind, settled, view.colorScheme)}${errors}`, grade: null };
    // Without Stories the whole page is the capture, in the asked scheme; with them, sheets reload it in each scheme.
    const layout = page.stories;
    if (view.stories?.length && !layout.length) throw new Error(`${target.path} has no Stories to pick from.`);
    const whole = layout.length ? null : await this.#capture(target, kind, settled, view.colorScheme);
    // A failed grade must not cost the screenshots.
    const grade = Object.keys(view.controls ?? {}).length ? null : await this.#grade(target).catch((error: unknown) => ({ report: null, error: message(error) }));
    if (whole !== null) return { output: `${whole}${errors}`, grade };
    const { sheets, unmatched } = visSheets(layout, view.stories);
    if (unmatched.length) {
      throw new Error(`No story of ${target.path} has the id or title ${unmatched.map(name => JSON.stringify(name)).join(", ")}; its stories: ${layout.map(story => JSON.stringify(story.title)).join(", ")}.`);
    }
    return { output: `${await this.#sheets(target, sheets, view)}${errors}`, grade };
  }

  /**
   * The full page at the user's picks, every story drawn, once it settles or the settle limit passes: synced state lives
   * only where stories render, outside previews, so it is all read on the first render, while a page that animates
   * forever never goes quiet.
   */
  async present(target: VisBrowseTarget): Promise<VisPage> {
    await this.#load(target, this.#hostPage(target), `Reading which controls vis ${target.path} uses`);
    await this.#settle(target);
    return await this.#report(target);
  }

  /** Screenshots a document on a standalone page, with no network and no session to serve it. */
  async inspectDocument(target: VisDocumentTarget) {
    return await this.#check(target, frameVisDocument(target.document, {}, { audience: "agent" }), "screenshot", false);
  }

  async end(target: Pick<BrowseOwner, "sessionId" | "threadId" | "cwd">, options: { strict?: boolean } = {}) {
    const failures: Error[] = [];
    try {
      await this.#port.stop({ session: visBrowseSessionName(target.sessionId), threadId: target.threadId, cwd: target.cwd });
    } catch (error) {
      this.#log({ source: "VIS", subject: `browser ${visBrowseSessionName(target.sessionId)} stop`, status: "failed", error });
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

  #frameUrl(target: VisBrowseTarget, view: VisCheckView, focus: string | null = null) {
    const origin = this.#visOrigin();
    if (!origin) throw new Error("Vis browser checks are unavailable until the daemon's vis listener is up.");
    const url = new URL(daemonVisPath(target.sessionId, "live"), origin);
    url.searchParams.set(VIS_AUDIENCE_PARAM, view.asUser ? "user" : "agent");
    url.searchParams.set(VIS_CHECK_PARAM, "1");
    url.searchParams.set(VIS_REVISION_PARAM, String(target.revision));
    if (focus !== null) url.searchParams.set(VIS_FOCUS_PARAM, focus);
    return url.href;
  }

  #hostPage(target: VisBrowseTarget, view: VisCheckView = {}) {
    return hostVisFrame(this.#frameUrl(target, view), view.controls);
  }

  /**
   * Each sheet loads as its own page, once per colour scheme (frames follow the page's), in a viewport already holding
   * every frame, and is captured at its full size once every frame has settled, then frame by frame into the thread's
   * scratch folder; the check's own overrides apply under each frame's.
   */
  async #sheets(target: VisBrowseTarget, sheets: readonly VisSheet[], view: VisCheckView) {
    const schemes: readonly VisColorScheme[] = view.colorScheme ? [view.colorScheme] : ["light", "dark"];
    const captured: Parameters<typeof formatVisSheetResult>[1][number][] = [];
    const notes = new Set<string>();
    const scratch = await this.#files.scratchFolder(target.threadId);
    for (const sheet of sheets) {
      const grid = { columns: sheet.frames.length > 1 ? 2 : 1, width: FRAME_WIDTH };
      const html = hostVisSheet(sheet.frames.map(frame => ({
        label: frame.label, url: this.#frameUrl(target, view, sheet.id), controls: { ...view.controls, ...frame.controls },
      })), grid);
      const labels = sheet.frames.map(frame => frame.label);
      for (const colorScheme of schemes) {
        const summary = `Screenshotting story ${sheet.title} of vis ${target.path} in ${colorScheme}`;
        await this.#load(target, html, summary, colorScheme, visSheetViewport(labels.length, grid));
        const size = await this.#settleSheet(target);
        if (size.settled === "busy") notes.add(`Some frames of ${JSON.stringify(sheet.title)} were still changing after ${VIS_FRAME_SETTLE_LIMIT_MS / 1_000}s; they may be mid-update.\n`);
        if (size.tallest >= VIS_FRAME_MAX_HEIGHT) notes.add(`${JSON.stringify(sheet.title)} is taller than the ${VIS_FRAME_MAX_HEIGHT}px frame; only its top shows, for you and the user.\n`);
        const frames = labels.map((_label, index) => `screenshot '[${VIS_SHEET_FRAME_ATTRIBUTE}="${index}"]'`).join("\n");
        const [imageUrl = null, ...frameUrls] = await this.#screenshots(target, `${sized(size.width, size.height, colorScheme)}\nscreenshot\n${frames}`, summary);
        const { folder, files } = visCheckFrameFiles(target.path, sheet.id, colorScheme, labels);
        const directory = path.join(scratch, ...folder);
        await this.#saveFrames(target.threadId, directory, files, frameUrls);
        captured.push({ title: sheet.title, colorScheme, frames: labels, imageUrl, folder: directory, files });
      }
    }
    return `${formatVisSheetResult(target.path, captured)}${[...notes].join("")}`;
  }

  /** Replaces a sheet's saved frames, so a removed option's old image never lingers beside the new ones. */
  async #saveFrames(threadId: string, directory: string, files: readonly string[], assetUrls: readonly string[]) {
    if (assetUrls.length !== files.length) throw new Error(`Browse returned ${assetUrls.length} frame images for ${files.length} frames.`);
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    await Promise.all(files.map(async (file, index) => {
      const image = await this.#files.readImage(threadId, assetUrls[index]!);
      if (!image) throw new Error(`The frame image for ${file} was not stored.`);
      await writeFile(path.join(directory, file), image);
    }));
  }

  /** The sheet page's own report of every frame settling, then its full size and its tallest frame. */
  async #settleSheet(target: BrowseOwner) {
    // The body shrink-wraps the grid; the root's scroll size never drops below the viewport, so it cannot size one.
    const script = `\`\`\`js\nconst settled = await window.${VIS_HOST_SETTLED_GLOBAL};\nconst sheet = document.body.getBoundingClientRect();\n`
      + `return { settled, width: Math.ceil(sheet.width), height: Math.ceil(sheet.height), `
      + `tallest: Math.max(0, ...[...document.querySelectorAll("iframe")].map(frame => Math.ceil(frame.getBoundingClientRect().height))) };\n\`\`\``;
    const stdout = await this.#script(target, script, `Waiting for a sheet of ${target.path} to settle`);
    const size = z.number().int().nonnegative();
    const schema = z.object({ result: z.object({ settled: z.enum(["quiet", "busy"]), width: size, height: size, tallest: size }) });
    const result = conformToZodSchema(schema, JSON.parse(stdout));
    if (!result.success || result.discardedPaths.length || result.repairedPaths.length) throw new Error("The vis sheet page never said whether it settled.");
    return result.data.result;
  }

  /** The loaded check page's report on itself, as its frame gives it; a frame that never answers fails the check. */
  async #report(target: BrowseOwner): Promise<VisPage> {
    const stdout = await this.#script(target, `\`\`\`js\nreturn await window.${VIS_HOST_LAYOUT_GLOBAL}();\n\`\`\``, `Reading the stories of vis ${target.path}`);
    const answer = conformToZodSchema(z.object({ result: VisPageSchema.nullable() }), JSON.parse(stdout));
    if (!answer.success || answer.discardedPaths.length || answer.repairedPaths.length) throw new Error("The vis page reported its stories in an unreadable shape.");
    if (answer.data.result === null) throw new Error(`The vis page never reported its stories within ${VIS_FRAME_LAYOUT_LIMIT_MS / 1_000}s.`);
    return answer.data.result;
  }

  async #check(target: BrowseOwner, html: string, kind: "snapshot" | "screenshot", framed: boolean, colorScheme?: VisColorScheme) {
    const verb = kind === "snapshot" ? "Snapshotting" : "Screenshotting";
    await this.#load(target, html, `${verb} vis of ${target.path}`, colorScheme);
    return await this.#capture(target, kind, framed ? await this.#settle(target) : null, colorScheme);
  }

  /** Captures the loaded page; `settled` is its frame's settling, or null for a standalone page. */
  async #capture(target: BrowseOwner, kind: "snapshot" | "screenshot", settled: { result: VisFrameSettle; height: number } | null, colorScheme: VisColorScheme | undefined) {
    const verb = kind === "snapshot" ? "Snapshotting" : "Screenshotting";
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
    const imageUrl = settled
      ? await this.#sizedScreenshot(target, { width: FRAME_WIDTH, height: Math.max(FRAME_WIDTH, settled.height) }, colorScheme, `${verb} vis of ${target.path}`)
      : await this.#screenshot(target, "screenshot --full-page", `${verb} vis of ${target.path}`);
    return `${formatVisScreenshotResult(target.path, imageUrl)}${notes}`;
  }

  /**
   * Chromium leaves a cross-origin frame unpainted below the viewport during full-page capture, so the viewport grows to
   * hold the whole page and a plain capture takes it, in one script.
   */
  async #sizedScreenshot(target: BrowseOwner, size: { width: number; height: number }, colorScheme: VisColorScheme | undefined, summary: string) {
    return await this.#screenshot(target, `${sized(size.width, size.height, colorScheme)}\nscreenshot`, summary);
  }

  /** The stored image of a script ending in a screenshot. */
  async #screenshot(target: BrowseOwner, script: string, summary: string) {
    const image = (await this.#screenshots(target, script, summary)).at(-1);
    if (!image) throw new Error("Browse screenshot did not return an image.");
    return image;
  }

  /** Every stored image a script's screenshots returned, in order; a script's output joins each line's pretty JSON. */
  async #screenshots(target: BrowseOwner, script: string, summary: string) {
    const stdout = await this.#script(target, script, summary);
    return stdout.trim().split(/\n(?=\{)/u).flatMap(chunk => {
      let parsed: unknown = null;
      try { parsed = JSON.parse(chunk); } catch { return []; }
      const result = conformToZodSchema(z.object({ assetUrl: z.string().min(1) }), parsed);
      return result.success && !result.discardedPaths.length && !result.repairedPaths.length ? [result.data.assetUrl] : [];
    });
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
  async #load(target: BrowseOwner, html: string, summary: string, colorScheme?: VisColorScheme, size = { width: FRAME_WIDTH, height: FRAME_WIDTH }) {
    await this.#writePage(target.sessionId, html);
    const script = `open ${pathToFileURL(this.#page(target.sessionId)).href} --headless\n${sized(size.width, size.height, colorScheme)}`;
    await this.#script(target, script, summary);
  }

  /** Script requests answer with one command response; failures carry `error`. */
  async #script(target: BrowseOwner, script: string, summary: string) {
    const response = await this.#port.execute({
      cwd: target.cwd,
      threadId: target.threadId,
      session: visBrowseSessionName(target.sessionId),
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
