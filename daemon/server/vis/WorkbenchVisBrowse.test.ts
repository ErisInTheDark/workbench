/* No production exports. Protect the vis browser's page (the served render framed in the card's sandbox; previews standalone with no network), waiting for the page to settle before a check, whole-height screenshots of pages without Stories, per-story sheets in each scheme with focused frames under their own picks, loaded with every frame in view and saved frame by frame (stale frames replaced), story narrowing, per-check control overrides and colour scheme, snapshot text, screenshot image references, page grades on plain screenshots only, the page's own reported problems, what the whole page reads, surfaced Browse failures, and cleanup on end. */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import type { WorkbenchBrowseAgentScriptInlineRequest } from "workbench-shared/types";
import { parseVisScreenshotImages } from "workbench-shared/workbench/vis/vis-contract";
import {
  VIS_FRAME_MAX_HEIGHT, VIS_FRAME_SANDBOX, VIS_HOST_GRADE_GLOBAL, VIS_HOST_LAYOUT_GLOBAL, visSheetViewport, type VisFrameSettle,
} from "workbench-shared/workbench/vis/vis-frame";
import { readVisFrameQuery } from "workbench-shared/workbench/vis/vis-url";
import WorkbenchVisBrowse from "./WorkbenchVisBrowse";

const SESSION = "01234567-89ab-4cde-8f01-23456789abcd";

async function fixture(context: TestContext, reply: (request: WorkbenchBrowseAgentScriptInlineRequest) => Response, visOrigin: string | null = "http://127.0.0.1:4000") {
  const temporary = await WorkbenchTemporaryDirectory.create("vis-browse-");
  context.after(() => temporary.dispose());
  const requests: WorkbenchBrowseAgentScriptInlineRequest[] = [];
  const stops: string[] = [];
  const logs: string[] = [];
  const scratch = path.join(temporary.path, "scratch");
  const browse = new WorkbenchVisBrowse({
    directory: temporary.path,
    port: {
      execute: async request => { requests.push(request); return reply(request); },
      stop: async request => { stops.push(request.session); },
    },
    visOrigin: () => visOrigin,
    files: { scratchFolder: async () => scratch, readImage: async (_threadId, assetUrl) => new TextEncoder().encode(assetUrl) },
    log: entry => logs.push(plainProcessLog(entry)),
  });
  const target = { sessionId: SESSION, threadId: "thread", cwd: temporary.path, path: "mock.tsx", revision: 7 };
  return { browse, requests, stops, logs, target, scratch };
}

/** Script requests answer with one command response whose stdout joins every line's pretty-printed JSON. */
const reply = (stdout: string) => Response.json({ ok: true, durationMs: 1, exitCode: 0, stderr: "", stdout });
const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;

const stepOf = (request: WorkbenchBrowseAgentScriptInlineRequest) =>
  request.script.startsWith("open ") ? "open"
    : request.script.includes(VIS_HOST_GRADE_GLOBAL) ? "grade"
    : request.script.includes(VIS_HOST_LAYOUT_GLOBAL) ? "layout"
    : request.script.includes("document.body") ? "sheet"
    : request.script.startsWith("```js") ? "settle"
    : "check";

/**
 * Answers each step of a check: opening the page, waiting for it to settle (reporting the frame's height), reading its
 * stories (none: a whole-page capture), waiting on a sheet, sizing the viewport, the snapshot or screenshot itself, then
 * the page's grade (null: the page never answered).
 */
const steps = (
  check: object, settle: VisFrameSettle = "quiet", height = 1_200, grade: object | null = null, layout: object[] = [],
  page: { read?: string[]; errors?: string[] } = {},
) => (request: WorkbenchBrowseAgentScriptInlineRequest) => {
  const step = stepOf(request);
  if (step === "open") return reply(`${json({ url: "file:///page" })}${json({ viewport: true })}`);
  if (step === "grade") return reply(json({ result: grade }));
  if (step === "layout") return reply(json({ result: { stories: layout, read: page.read ?? [], errors: page.errors ?? [] } }));
  if (step === "sheet") return reply(json({ result: { settled: settle, width: 1788, height, tallest: height } }));
  if (step === "settle") return reply(json({ result: { settled: settle, height } }));
  // A sized capture's script reports its viewport line before its captures, each answering the same way.
  const captures = Math.max(1, request.script.split("\n").filter(line => line.startsWith("screenshot")).length);
  return reply(`${request.script.includes("\nscreenshot") ? `${json({ colorScheme: "clear" })}${json({ viewport: true })}` : ""}${json(check).repeat(captures)}`);
};

async function openedPage(request: WorkbenchBrowseAgentScriptInlineRequest) {
  const page = fileURLToPath(/^open (\S+)/u.exec(request.script)![1]!);
  return { page, html: await readFile(page, "utf8") };
}

test("a successful HTTP response cannot hide a failed browser stop", async () => {
  await assert.rejects(
    WorkbenchVisBrowse.checkStopResponse(Response.json({ stopped: false, result: { ok: false, error: "stop failed" } })),
    /stop failed/u,
  );
  await WorkbenchVisBrowse.checkStopResponse(Response.json({ stopped: true, result: { ok: true } }));
});

test("a snapshot frames the session's served render the way the card does and returns its tree", async context => {
  const f = await fixture(context, steps({ tree: "[0-1] RootWebArea" }));
  assert.deepEqual(await f.browse.inspect(f.target, "snapshot"), { output: "[0-1] RootWebArea\n", grade: null });
  const [request] = f.requests;
  assert.equal(request!.session, "vis-01234567");
  assert.ok(f.requests.every(({ hiddenScreenshots }) => hiddenScreenshots === true), "vis checks stay out of the user's transcript");  const { page, html } = await openedPage(request!);
  const frame = /<iframe sandbox="([^"]*)" src="([^"]*)"/u.exec(html);
  assert.equal(frame?.[1], VIS_FRAME_SANDBOX, "the check gets the card's origin rules, storage included");
  const url = new URL(frame![2]!.replaceAll("&amp;", "&"));
  assert.equal(`${url.origin}${url.pathname}`, `http://127.0.0.1:4000/daemon/vis/${SESSION}/live/`);
  assert.equal(url.searchParams.get("wb-audience"), "agent");
  await f.browse.end(f.target);
  assert.deepEqual(f.stops, ["vis-01234567"]);
  await assert.rejects(access(page), /ENOENT/u);
});

test("a refresh points the page a reload opens at the newer render, without driving the browser, until the vis ends", async context => {
  const f = await fixture(context, () => reply(json({ url: "file:///page" })));
  await f.browse.open(f.target);
  const { page } = await openedPage(f.requests[0]!);
  const refreshed = f.browse.refresh({ ...f.target, revision: 8 });
  const ended = f.browse.end(f.target);
  await refreshed;
  await ended;
  assert.equal(f.requests.length, 1, "a refresh never navigates the session");
  await assert.rejects(access(page), /ENOENT/u, "a refresh queued before the end cannot bring the page back");

  const live = { ...f.target, sessionId: "fedcba98-7654-4321-8fed-cba987654321", revision: 9 };
  await f.browse.refresh(live);
  assert.match(await readFile(page.replace(f.target.sessionId, live.sessionId), "utf8"), /wb-r=9/u);
});

test("a preview screenshots its document standalone, with no network", async context => {
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl: "/api/transcript-assets/thread/shot.png" }));
  await f.browse.inspectDocument({ ...f.target, document: "<p>hi</p>" });
  assert.deepEqual(f.requests.map(stepOf), ["open", "check"], "a static preview has no frame to wait on");
  const { html } = await openedPage(f.requests[0]!);
  assert.match(html, /Content-Security-Policy[^>]*default-src 'none'/u);
  assert.ok(html.endsWith("<p>hi</p>"));
});

test("a screenshot names the stored image so its transcript entry can show it", async context => {
  const assetUrl = "/api/transcript-assets/thread/shot.png";
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl, injected: true }));
  const { output } = await f.browse.inspect(f.target, "screenshot");
  assert.deepEqual(parseVisScreenshotImages(output), [assetUrl]);
  assert.deepEqual(parseVisScreenshotImages("Image: https://example.com/x.png"), [], "only Workbench transcript assets render");
});

const CODE_STORY = {
  id: "code", title: "you open a code file", view: null, states: ["menu open"],
  questions: [{ id: "counts", label: "counts", values: ["button", "label"], picked: "button" }],
};

test("a page with Stories screenshots one sheet per story and scheme, each frame focused on its story under its own picks", async context => {
  const assetUrl = "/api/transcript-assets/thread/shot.png";
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", 900, null, [CODE_STORY]));
  const { output } = await f.browse.inspect(f.target, "screenshot", { controls: { theme: "\"dark\"" } });
  assert.deepEqual(f.requests.map(stepOf), ["open", "settle", "layout", "open", "sheet", "check", "open", "sheet", "check"]);
  const opens = f.requests.filter(request => stepOf(request) === "open");
  assert.deepEqual(opens.slice(1).map(request => request.script.split("\n")[1]), ["emulate color-scheme light", "emulate color-scheme dark"]);
  const sheet = (await openedPage(opens[1]!)).html;
  const urls = [...sheet.matchAll(/<iframe [^>]*src="([^"]*)"/gu)].map(match => new URL(match[1]!.replaceAll("&amp;", "&")));
  assert.deepEqual(urls.map(url => readVisFrameQuery(url.searchParams).focus), ["code", "code", "code"]);
  assert.ok(sheet.includes(JSON.stringify([
    { theme: "\"dark\"" }, { theme: "\"dark\"", counts: "\"label\"" }, { theme: "\"dark\"", "story-view:code": "\"menu open\"" },
  ])), "the check's overrides apply under each frame's own");
  const viewport = visSheetViewport(3, { columns: 2, width: 870 });
  assert.equal(opens[1]!.script.split("\n")[2], `viewport ${viewport.width} ${viewport.height}`,
    "the sheet loads with every frame in view, since Chromium never paints cross-origin frames outside it");
  assert.match(f.requests.filter(request => stepOf(request) === "check")[0]!.script, /^emulate color-scheme light\nviewport 1788 900\nscreenshot\n/u);
  assert.deepEqual(parseVisScreenshotImages(output), [assetUrl, assetUrl]);
  assert.match(output, /Sheet "you open a code file" · dark: as picked \| counts: label \| state: menu open/u);
  for (const scheme of ["light", "dark"]) {
    const folder = path.join(f.scratch, "vis-checks", "mock", "code", scheme);
    const files = (await readdir(folder)).sort();
    assert.equal(files.length, 3, "every frame is saved alone");
    assert.match(output, new RegExp(`Frames in ${folder.replaceAll("\\", "\\\\")}: ${files.join(", ")}`, "u"));
  }
});

test("a rerun replaces a sheet's saved frames, so a dropped option's image never lingers", async context => {
  const layout: object[] = [CODE_STORY];
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl: "/api/transcript-assets/thread/shot.png" }, "quiet", 900, null, layout));
  const folder = path.join(f.scratch, "vis-checks", "mock", "code", "dark");
  await f.browse.inspect(f.target, "screenshot", { colorScheme: "dark" });
  assert.equal((await readdir(folder)).length, 3);
  layout.splice(0, 1, { ...CODE_STORY, states: [], questions: [] });
  await f.browse.inspect(f.target, "screenshot", { colorScheme: "dark" });
  assert.deepEqual(await readdir(folder), ["01-as-picked.png"]);
});

test("stories narrow the sheets, and a name matching no story fails with the ones there are", async context => {
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl: "/api/transcript-assets/thread/shot.png" }, "quiet", 900, null, [CODE_STORY]));
  await assert.rejects(f.browse.inspect(f.target, "screenshot", { stories: ["nope"] }), /"nope".*"you open a code file"/u);
  const { output } = await f.browse.inspect(f.target, "screenshot", { stories: ["code"], colorScheme: "dark" });
  assert.equal(parseVisScreenshotImages(output).length, 1);
});

test("a check captures once the page settles, and says when it never did", async context => {
  const assetUrl = "/api/transcript-assets/thread/shot.png";
  const quiet = await fixture(context, steps({ screenshot: "captured", assetUrl }));
  const settled = (await quiet.browse.inspect(quiet.target, "screenshot")).output;
  assert.deepEqual(quiet.requests.map(stepOf), ["open", "settle", "layout", "check", "grade"]);
  assert.doesNotMatch(settled, /still changing/u);

  const busy = await fixture(context, steps({ tree: "[0-1] RootWebArea" }, "busy"));
  const snapshot = (await busy.browse.inspect(busy.target, "snapshot")).output;
  assert.ok(snapshot.startsWith("[0-1] RootWebArea\n"));
  assert.match(snapshot, /still changing/u);
});

test("a screenshot holds the whole frame in the viewport instead of stitching a full-page capture", async context => {
  const assetUrl = "/api/transcript-assets/thread/shot.png";
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", 2_480));
  const { output } = await f.browse.inspect(f.target, "screenshot");
  const capture = f.requests.find(request => stepOf(request) === "check");
  assert.equal(capture!.script, "emulate color-scheme clear\nviewport 870 2480\nscreenshot", "the capture sizes the viewport to the whole frame first");
  assert.doesNotMatch(output, /taller/u);

  const tall = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", VIS_FRAME_MAX_HEIGHT));
  assert.match((await tall.browse.inspect(tall.target, "screenshot")).output, new RegExp(`taller than the ${VIS_FRAME_MAX_HEIGHT}px frame`, "u"));
});

test("a check emulates its asked colour scheme, and the next check clears it", async context => {
  const f = await fixture(context, steps({ tree: "[0-1] RootWebArea" }));
  await f.browse.inspect(f.target, "snapshot", { colorScheme: "dark" });
  await f.browse.inspect(f.target, "snapshot");
  const opens = f.requests.filter(request => stepOf(request) === "open").map(request => request.script.split("\n")[1]);
  assert.deepEqual(opens, ["emulate color-scheme dark", "emulate color-scheme clear"]);
});

test("a check can draw as the user sees the page while still waiting for it to settle", async context => {
  const f = await fixture(context, steps({ tree: "[0-1] RootWebArea" }));
  await f.browse.inspect(f.target, "snapshot", { asUser: true });
  const frame = new URL(/<iframe [^>]*src="([^"]*)"/u.exec((await openedPage(f.requests[0]!)).html)![1]!.replaceAll("&amp;", "&"));
  const query = readVisFrameQuery(frame.searchParams);
  assert.equal(query.audience, "user");
  assert.equal(query.check, true);
  assert.deepEqual(f.requests.map(stepOf), ["open", "settle", "layout", "check"]);
});

test("snapshots and screenshots end with every problem the page reported about itself", async context => {
  const assetUrl = "/api/transcript-assets/thread/shot.png";
  const errors = ["useVisState(\"view\") runs inside the preview of story \"code\"."];
  const snapshot = await fixture(context, steps({ tree: "[0-1] RootWebArea" }, "quiet", 1_200, null, [], { errors }));
  assert.match((await snapshot.browse.inspect(snapshot.target, "snapshot")).output, /^\[0-1\] RootWebArea\nError: useVisState\("view"\)/u);
  const sheets = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", 900, null, [CODE_STORY], { errors }));
  assert.match((await sheets.browse.inspect(sheets.target, "screenshot", { colorScheme: "dark" })).output, /\nError: useVisState\("view"\)/u);
});

test("what the page reads comes from the agent's whole page at the user's picks, once it settles or stops waiting", async context => {
  const quiet = await fixture(context, steps({}, "quiet", 900, null, [CODE_STORY], { read: ["counts"] }));
  assert.deepEqual((await quiet.browse.present(quiet.target)).read, ["counts"]);
  assert.equal(new URL(/<iframe [^>]*src="([^"]*)"/u.exec((await openedPage(quiet.requests[0]!)).html)![1]!.replaceAll("&amp;", "&")).searchParams.get("wb-audience"), "agent",
    "the agent's page draws every story at once");
  const busy = await fixture(context, steps({}, "busy", 900, null, [CODE_STORY], { read: ["counts"] }));
  assert.deepEqual((await busy.browse.present(busy.target)).read, ["counts"], "a page animating forever still says what it read");
  assert.deepEqual(busy.requests.map(stepOf), ["open", "settle", "layout"]);
});

test("control overrides reach only the check page that asked for them", async context => {
  const f = await fixture(context, steps({ tree: "[0-1] RootWebArea" }));
  await f.browse.inspect(f.target, "snapshot", { controls: { "closed record": "\"line\"" } });
  const overridden = (await openedPage(f.requests[0]!)).html;
  assert.ok(overridden.includes(JSON.stringify({ "closed record": "\"line\"" })));
  await f.browse.inspect(f.target, "snapshot");
  const plain = (await openedPage(f.requests.filter(request => stepOf(request) === "open")[1]!)).html;
  assert.doesNotMatch(plain, /closed record/u);
});

test("only a screenshot of the user's own picks is graded, and a page's report or failure comes back with it", async context => {
  const assetUrl = "/api/transcript-assets/thread/shot.png";
  const report = { stages: ["one"], questions: [], stable: true };
  const f = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", 1_200, { report, error: null }));
  assert.deepEqual((await f.browse.inspect(f.target, "screenshot")).grade, { report, error: null });
  assert.equal((await f.browse.inspect(f.target, "screenshot", { controls: { lead: "\"tint\"" } })).grade, null, "overrides probe one option, not the round");

  const silent = await fixture(context, steps({ screenshot: "captured", assetUrl }));
  assert.deepEqual((await silent.browse.inspect(silent.target, "screenshot")).grade, { report: null, error: null }, "a page that never answers reports none");
  const thrown = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", 1_200, { report: null, error: "boom" }));
  assert.deepEqual((await thrown.browse.inspect(thrown.target, "screenshot")).grade, { report: null, error: "boom" });
  const malformed = await fixture(context, steps({ screenshot: "captured", assetUrl }, "quiet", 1_200, { report: { stages: 3 }, error: null }));
  const graded = await malformed.browse.inspect(malformed.target, "screenshot");
  assert.equal(graded.grade?.report, null);
  assert.deepEqual(parseVisScreenshotImages(graded.output), [assetUrl], "a bad grade never costs the screenshot");
});

test("a screenshot without an image reports failure", async context => {
  const f = await fixture(context, steps({ screenshot: "captured" }));
  await assert.rejects(f.browse.inspect(f.target, "screenshot"), /screenshot.*image/i);
});

test("strict cleanup reports a failed browser stop", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("vis-cleanup-");
  context.after(() => temporary.dispose());
  const browse = new WorkbenchVisBrowse({
    directory: temporary.path,
    port: {
      execute: async () => reply(json({})),
      stop: async () => { throw new Error("browser stop failed"); },
    },
    visOrigin: () => null,
    files: { scratchFolder: async () => temporary.path, readImage: async () => null },
    log: () => {},
  });
  await assert.rejects(browse.end({ sessionId: "test", threadId: "thread", cwd: temporary.path }, { strict: true }), /cleanup/i);
});

test("a failed Browse step surfaces its error; a failed eager open only warns", async context => {
  const f = await fixture(context, () => Response.json({ ok: false, durationMs: 1, exitCode: 1, stderr: "", stdout: "", error: "net::ERR_FILE_NOT_FOUND" }));
  await assert.rejects(f.browse.inspect(f.target, "screenshot"), /ERR_FILE_NOT_FOUND/u);
  await f.browse.open(f.target);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0]!, /open failed\n.*net::ERR_FILE_NOT_FOUND/u);
});

test("checks fail plainly while the daemon's vis listener is down", async context => {
  const f = await fixture(context, () => reply(json({})), null);
  await assert.rejects(f.browse.inspect(f.target, "snapshot"), /vis listener/u);
  assert.equal(f.requests.length, 0);
});
