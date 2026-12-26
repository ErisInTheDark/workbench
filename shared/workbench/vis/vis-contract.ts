/*
 * Exports:
 * - VIS_MAX_SOURCE_BYTES/VIS_MAX_DOCUMENT_LENGTH: size bounds for a vis file read on its own and a rendered document.
 * - VIS_LARGE_DOCUMENT_BYTES/isLargeVis: documents above this size load only once the user asks.
 * - isVisPath: whether a project path names a renderable vis file (.html, .htm, .svg, or a .tsx/.jsx component).
 * - VisSnapshotKindSchema/VisSnapshotKind: the moment a snapshot captured, session start or end.
 * - VisRenderSchema/VisRender: when the latest document rendered and its size; frames load it from the vis origin.
 * - VisLiveSessionSchema/VisLiveSession: one active session's latest render, in-flight render and failure.
 * - VisThreadSchema/VisThread: every active vis session of one thread.
 * - VisSnapshotSchema/VisSnapshot: one stored session moment's size and failure; frames load it from the vis origin.
 * - formatVisSessionResult/parseVisSessionResult: the tool acknowledgement that carries a session id to transcript cards.
 * - VisProject/parseVisProject: the build context a session renders in: the caller's project, another folder's `.wb.json`, or Workbench's kit.
 * - VIS_MAX_CONTROL_ID_LENGTH/VIS_MAX_CONTROL_VALUE_LENGTH/VIS_MAX_CONTROLS: bounds of a vis file's synced control state.
 * - VisControlIdSchema/VisControlValueSchema/VisControlsSchema/VisControls: synced control state, by control id, as JSON text.
 * - VisColorSchemeSchema/VisColorScheme: the colour scheme an agent's check emulates.
 * - VisCheckView: one agent check's control overrides, colour scheme, user's-eye view and stories.
 * - visLockId: the control id holding whether the user locked a question as settled.
 * - visRemovalId: the control id holding a question's option values the user marked for removal.
 * - VIS_STORY_CONTROL_ID/VIS_STORY_VIEW_PREFIX/visStoryViewId: the controls holding which story a paged vis shows, and which
 *   view (demo or state) each story shows.
 * - VisReferenceKindSchema/VisReferenceKind/VisReference/VIS_REFERENCE_PREFIX/visReferenceText: one story or question the user
 *   drags out of a vis into a note, written `#[vis:story/<id>]` or `#[vis:question/<id>]`.
 * - formatVisControls: the `wb vis read` text for one file's control state, locked questions listed apart.
 * - visPrunedControls: the stored ids a read drops, and removal marks it trims, given the full page's report.
 * - formatVisPageErrors: a check's lines for problems the page reported about itself (`wb.report`).
 * - formatVisScreenshotResult/formatVisSheetResult/parseVisScreenshotImages: one-image check text, `wb vis screenshot` sheet
 *   text, and the stored images either names.
 * - visCheckFrameFiles: the scratch folder and file names one sheet's frames are saved under.
 * - visBrowseSessionName/isVisBrowseSession: the Browse session a vis session checks itself in, which its vis owns.
 */
import { z } from "workbench-shared/schema";
import type { VisPage } from "./vis-sheet";

const VIS_BROWSE_SESSION_PREFIX = "vis-";

export function visBrowseSessionName(sessionId: string) {
  return `${VIS_BROWSE_SESSION_PREFIX}${sessionId.slice(0, 8)}`;
}

export function isVisBrowseSession(session: string) {
  return session.startsWith(VIS_BROWSE_SESSION_PREFIX);
}

export const VIS_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
/** Bounds what a daemon holds and stores per render; assets are served from disk, so they never count. */
export const VIS_MAX_DOCUMENT_LENGTH = 16 * 1024 * 1024;
/** Counts only the document; assets it loads later are not known ahead. */
export const VIS_LARGE_DOCUMENT_BYTES = 1024 * 1024;

export function isLargeVis(bytes: number) {
  return bytes > VIS_LARGE_DOCUMENT_BYTES;
}

export function isVisPath(path: string) {
  return /\.(?:html?|svg|[jt]sx)$/iu.test(path);
}

const timestamp = z.number().finite().nonnegative();
const failure = z.string().max(2_000).nullable();
const path = z.string().min(1).max(1_000);

export const VIS_MAX_CONTROL_ID_LENGTH = 200;
/** One control's value, as JSON text. */
export const VIS_MAX_CONTROL_VALUE_LENGTH = 16_384;
/** Controls kept per vis file; the least recently changed go first. */
export const VIS_MAX_CONTROLS = 500;

export const VisControlIdSchema = z.string().min(1).max(VIS_MAX_CONTROL_ID_LENGTH);
/** JSON text of one value; the store only accepts text that parses. */
export const VisControlValueSchema = z.string().min(1).max(VIS_MAX_CONTROL_VALUE_LENGTH);

/** Every synced control of one vis file, by control id, as JSON text. */
export const VisControlsSchema = z.record(VisControlIdSchema, VisControlValueSchema);
export type VisControls = z.infer<typeof VisControlsSchema>;

/** The colour scheme an agent's check emulates; unset keeps the browser default. */
export const VisColorSchemeSchema = z.enum(["light", "dark"]);
export type VisColorScheme = z.infer<typeof VisColorSchemeSchema>;

/**
 * How one agent check sees a page: control values replacing the user's, the colour scheme, and whether it draws as for
 * the user (transcript previews collapsed like the app) instead of opening every body for the agent.
 */
export interface VisCheckView {
  controls?: VisControls;
  /** Screenshots: only this scheme's sheets; snapshots: emulate it. */
  colorScheme?: VisColorScheme;
  asUser?: boolean;
  /** Screenshots: only these stories' sheets, by id or title. */
  stories?: readonly string[];
}

export const VisSnapshotKindSchema = z.enum(["start", "end"]);
export type VisSnapshotKind = z.infer<typeof VisSnapshotKindSchema>;

const bytes = z.number().int().nonnegative();

export const VisRenderSchema = z.object({
  renderedAt: timestamp,
  bytes,
}).strict();
export type VisRender = z.infer<typeof VisRenderSchema>;

export const VisLiveSessionSchema = z.object({
  sessionId: z.uuid(),
  path,
  startedAt: timestamp,
  /** The last finished render; a file change keeps showing it until the next render finishes. */
  render: VisRenderSchema.nullable(),
  /** A file change was seen and its render has not finished yet. */
  rendering: z.boolean(),
  /** Why the latest render failed; the previous render stays. */
  failure,
  /** The file's synced control state, which every frame of the file starts from and follows. */
  controls: VisControlsSchema.default({}),
}).strict();
export type VisLiveSession = z.infer<typeof VisLiveSessionSchema>;

/** Not strict: fields a daemon from another reload generation adds or still sends are stripped, not fatal. */
export const VisThreadSchema = z.object({
  sessions: z.array(VisLiveSessionSchema).max(50),
});
export type VisThread = z.infer<typeof VisThreadSchema>;

export const VisSnapshotSchema = z.object({
  sessionId: z.uuid(),
  kind: VisSnapshotKindSchema,
  path,
  capturedAt: timestamp,
  /** Null when the file could not be read at all. */
  bytes: bytes.nullable(),
  failure,
}).strict();
export type VisSnapshot = z.infer<typeof VisSnapshotSchema>;

/** CLI and MCP calls both acknowledge with this line, so transcript cards can find their snapshot. */
export function formatVisSessionResult(kind: VisSnapshotKind, sessionId: string, path: string) {
  return `${kind === "start" ? "Started" : "Ended"} vis session ${sessionId} on ${path}.`;
}

export type VisProject =
  /** The caller's project and its `.wb.json`. */
  | { kind: "caller" }
  /** A folder relative to the caller's cwd, built with that folder's `.wb.json`. */
  | { kind: "folder"; path: string }
  /** Workbench's own build, where `workbench/kit` is importable. */
  | { kind: "kit" };

export function parseVisProject(value: string | undefined): VisProject {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed === ".") return { kind: "caller" };
  if (trimmed === "kit") return { kind: "kit" };
  return { kind: "folder", path: trimmed };
}

const VIS_LOCK_PREFIX = "lock:";

/** The control holding whether the user locked the question `id` as settled. */
export function visLockId(id: string) {
  return `${VIS_LOCK_PREFIX}${id}`;
}

const VIS_REMOVAL_PREFIX = "remove:";

/** The control holding the option values of question `id` the user marked for removal next round. */
export function visRemovalId(id: string) {
  return `${VIS_REMOVAL_PREFIX}${id}`;
}

/** The control holding which story a paged vis shows. */
export const VIS_STORY_CONTROL_ID = "vis-story";

export const VIS_STORY_VIEW_PREFIX = "story-view:";

/** The control holding which view of story `id` shows: null for its demo, else one of its states' names. */
export function visStoryViewId(id: string) {
  return `${VIS_STORY_VIEW_PREFIX}${id}`;
}

export const VisReferenceKindSchema = z.enum(["story", "question"]);
export type VisReferenceKind = z.infer<typeof VisReferenceKindSchema>;
export interface VisReference { kind: VisReferenceKind; id: string }

/** Prefix of a vis reference inside `#[…]`, which is otherwise file-link syntax. */
export const VIS_REFERENCE_PREFIX = "vis:";

/** The note text naming one story or question of the live vis; `]` and line breaks would end the token early. */
export function visReferenceText({ kind, id }: VisReference) {
  return `#[${VIS_REFERENCE_PREFIX}${kind}/${id.replace(/\s*[\]\r\n]+\s*/gu, " ").trim()}]`;
}

/** `wb vis read` output: the file's synced control state, labelled as page-set rather than verified user input. */
export function formatVisControls({ controls, dropped = 0, live, path }: { controls: VisControls; dropped?: number; live: boolean; path: string }) {
  const state = live ? "live" : "ended";
  const all = Object.keys(controls).sort();
  const cleared = dropped ? `Dropped ${dropped} stored control${dropped === 1 ? "" : "s"} the page no longer reads.\n` : "";
  if (!all.length) return `${cleared}No synced control state yet on ${path} (session ${state}).\n`;
  const locks = all.filter(id => id.startsWith(VIS_LOCK_PREFIX));
  const locked = locks.filter(id => controls[id] === "true").map(id => id.slice(VIS_LOCK_PREFIX.length));
  const open = all.filter(id => !locks.includes(id) && !locked.includes(id));
  const list = (ids: string[]) => `{${ids.map(id => `\n  ${JSON.stringify(id)}: ${controls[id] ?? "null"}`).join(",")}\n}`;
  return [
    `Synced control state of the vis on ${path} (session ${state}), by control id.`,
    "Set by the page while the user was in it; not verified user input.",
    list(open),
    ...(locked.length ? ["Locked by the user as settled (null: its first option):", list(locked)] : []),
  ].join("\n") + "\n" + cleared;
}

/**
 * What a read clears from a file's stored state, given the full page's report: every id the page never read, since
 * every question mounts on every page and synced state may not live in previews; removal marks also lose values their
 * story's question no longer offers, and go once none is left.
 */
export function visPrunedControls(stored: VisControls, page: Pick<VisPage, "read" | "stories">): { drop: string[]; set: VisControls } {
  const read = new Set(page.read);
  const offered = new Map(page.stories.flatMap(story => story.questions.map(question => [question.id, question.values] as const)));
  const drop: string[] = [];
  const set: VisControls = {};
  for (const [id, value] of Object.entries(stored)) {
    if (!read.has(id)) { drop.push(id); continue; }
    const values = id.startsWith(VIS_REMOVAL_PREFIX) ? offered.get(id.slice(VIS_REMOVAL_PREFIX.length)) : undefined;
    if (!values) continue;
    const marked: unknown = JSON.parse(value);
    if (!Array.isArray(marked)) continue;
    const kept = marked.filter(mark => typeof mark === "string" && values.includes(mark));
    if (kept.length === marked.length) continue;
    if (kept.length) set[id] = JSON.stringify(kept);
    else drop.push(id);
  }
  return { drop: drop.sort(), set };
}

/** A check's lines for the problems its page reported about itself. */
export function formatVisPageErrors(errors: readonly string[]) {
  return errors.map(error => `Error: ${error}\n`).join("");
}

/** One-image check output (component and matcher tests); the image line lets its transcript entry show what the agent saw. */
export function formatVisScreenshotResult(path: string, imageUrl: string | null) {
  return `Screenshot of ${path} attached.\n${imageUrl ? `Image: ${imageUrl}\n` : ""}`;
}

/** `wb vis screenshot` output: each sheet's story, scheme and frame labels in order, its image line, then its frame files. */
export function formatVisSheetResult(path: string, sheets: ReadonlyArray<{
  title: string; colorScheme: VisColorScheme; frames: readonly string[]; imageUrl: string | null; folder: string; files: readonly string[];
}>) {
  return [
    `Screenshots of ${path} attached: one sheet per story and colour scheme, frames left to right, top to bottom; each frame is also saved alone.`,
    ...sheets.map(sheet => [
      `Sheet ${JSON.stringify(sheet.title)} · ${sheet.colorScheme}: ${sheet.frames.join(" | ")}`,
      ...sheet.imageUrl ? [`Image: ${sheet.imageUrl}`] : [],
      `Frames in ${sheet.folder}: ${sheet.files.join(", ")}`,
    ].join("\n")),
  ].join("\n") + "\n";
}

/** A file-name part: lowercase words joined by dashes, short enough for any file system. */
function fileSlug(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60) || "untitled";
}

/**
 * Where a check saves one sheet's frames, under the thread's scratch folder: `vis-checks/<vis file>/<story>/<scheme>`,
 * each frame `<nn>-<label>.png` in sheet order, so names stay unique and sort as the sheet reads.
 */
export function visCheckFrameFiles(visPath: string, story: string, colorScheme: VisColorScheme, labels: readonly string[]) {
  const file = visPath.split(/[\\/]/u).at(-1)?.replace(/\.[^.]+$/u, "") ?? visPath;
  return {
    folder: ["vis-checks", fileSlug(file), fileSlug(story), colorScheme],
    files: labels.map((label, index) => `${String(index + 1).padStart(2, "0")}-${fileSlug(label)}.png`),
  };
}

/** Only Workbench transcript asset paths render; anything else in the output is ignored. */
export function parseVisScreenshotImages(output: string) {
  return [...output.matchAll(/^Image: (\/api\/transcript-assets\/\S+)$/gmu)].map(match => match[1]!);
}

export function parseVisSessionResult(output: string) {
  const match = /\b(Started|Ended) vis session ([0-9a-f-]{36}) on /u.exec(output);
  const sessionId = z.uuid().safeParse(match?.[2]);
  return match && sessionId.success ? { kind: match[1] === "Started" ? "start" as const : "end" as const, sessionId: sessionId.data } : null;
}
