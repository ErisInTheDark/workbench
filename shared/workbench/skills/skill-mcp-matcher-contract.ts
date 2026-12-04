/*
 * Exports:
 * - SKILL_MCP_CHIP_ICONS/SkillMcpChipIcon: built-in icons a skill may name.
 * - SkillMcpIconSchema/SkillMcpIcon: a skill's chip or row icon: a built-in name or a single-colour svg drawing.
 * - SKILL_MCP_MATCHER_LIMITS: per-call deadline, runtime memory and output bounds for sandboxed matchers.
 * - SkillMcpCallSchema/SkillMcpCall: one MCP call as a matcher sees it.
 * - SkillMcpMemory: what one skill's matchers remembered in earlier calls.
 * - SkillMcpPartSchema/SkillMcpPart: one summary part a matcher returns.
 * - SkillMcpDisplaySchema/SkillMcpDisplay: where a matched call draws: a run step, hidden, or a stitched card.
 * - SkillMcpPresentationSchema/SkillMcpPresentation: everything one matcher says about one call.
 * - SkillMcpEventBatchSchema/SkillMcpEventBatch: one subscription's delivered events as an event matcher sees them.
 * - SkillMcpEventPresentationSchema/SkillMcpEventPresentation: everything one event matcher says about one batch.
 * - SkillMcpMatcherSubject: what matchers are asked about: one call, or one batch of delivered events.
 * - SkillMcpMatcherBundleSchema/SkillMcpMatcherBundle: one active skill's compiled matcher.
 * - SkillMcpMatcherCompilation: a thread's matcher bundles and compile failures.
 */
import { z } from "workbench-shared/schema";
import type { JsonValue } from "../thread/workbench-thread-items";
import { QUICKJS_STACK_BYTES } from "./quickjs-sandbox";

export const SKILL_MCP_CHIP_ICONS = [
  "terminal", "file", "search", "book", "folder", "eye", "git", "arc", "skill", "browser", "web", "image",
] as const;
export type SkillMcpChipIcon = typeof SKILL_MCP_CHIP_ICONS[number];

export const SKILL_MCP_MATCHER_LIMITS = {
  /** Matcher code for one call, after the call is loaded; a matcher answering slower is treated as stuck. */
  callDeadlineMs: 25,
  /** Parsing one call into the sandbox; a call too large to load gets no skill presentation, its matcher stays on. */
  callInputDeadlineMs: 250,
  /** First evaluation of a bundle, which defines its matcher. */
  loadDeadlineMs: 250,
  memoryBytes: 16 * 1024 * 1024,
  stackBytes: QUICKJS_STACK_BYTES,
  /** Room for a brand icon drawn on both a chip and its rows. */
  outputChars: 32_000,
  bundleChars: 2 * 1024 * 1024,
  /** One skill's remembered facts in one thread; the oldest keys leave first. */
  memoryChars: 64_000,
} as const;

const jsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonValue), z.record(z.string(), jsonValue),
]));

export const SkillMcpCallSchema = z.object({
  server: z.string(),
  tool: z.string(),
  arguments: jsonValue,
  /** The name the call kept its result under (`mcp_call` `keep`); its component then receives that kept result. */
  keep: z.string().nullable(),
  /** Null when only the invocation is known, as for `wb mcp call` commands summarised from their text. */
  status: z.enum(["inProgress", "completed", "failed"]).nullable(),
  error: z.string().nullable(),
  /** Structured content, else the joined text content; null while running, after expiry, or with nothing inline. */
  result: jsonValue.nullable(),
}).strict();
export type SkillMcpCall = z.infer<typeof SkillMcpCallSchema>;

/** What one skill's matchers remembered in earlier calls; matchers read it as `call.memory`. */
export type SkillMcpMemory = Readonly<Record<string, JsonValue>>;

const text = z.string().max(500);
const componentName = z.string().regex(/^[A-Z][A-Za-z0-9_]*$/u);
export const SkillMcpPartSchema = z.union([
  text,
  z.object({ code: text }).strict(),
  z.object({ primary: text }).strict(),
  z.object({ path: text }).strict(),
  z.object({ thread: text }).strict(),
  /** One of the skill's components drawn inline; `text` stands in until it renders and wherever a line is plain text. */
  z.object({ component: componentName, props: z.record(z.string(), jsonValue).optional(), text: text.min(1) }).strict(),
]);
export type SkillMcpPart = z.infer<typeof SkillMcpPartSchema>;

const familyId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u);
export const SkillMcpDisplaySchema = z.union([
  z.enum(["step", "hidden"]),
  z.object({ card: familyId, open: z.boolean().optional() }).strict(),
]);
export type SkillMcpDisplay = z.infer<typeof SkillMcpDisplaySchema>;

const viewBoxNumber = String.raw`-?\d+(?:\.\d+)?`;
/** A built-in icon by name, or a single-colour drawing; its paths only ever become `d` attributes. */
export const SkillMcpIconSchema = z.union([
  z.enum(SKILL_MCP_CHIP_ICONS),
  z.object({
    svg: z.object({
      paths: z.array(z.string().min(1).max(8_000)).min(1).max(16),
      viewBox: z.string().regex(new RegExp(`^${viewBoxNumber}(?: ${viewBoxNumber}){3}$`, "u")).optional(),
      mode: z.enum(["stroke", "fill"]).optional(),
    }).strict(),
  }).strict(),
]);
export type SkillMcpIcon = z.infer<typeof SkillMcpIconSchema>;

export const SkillMcpPresentationSchema = z.object({
  verb: z.tuple([z.string().min(1).max(40), z.string().min(1).max(40)]),
  summary: z.array(SkillMcpPartSchema).max(32).default([]),
  /** The call's row or card icon; else its chip's. */
  icon: SkillMcpIconSchema.optional(),
  chip: z.object({ id: familyId, verb: z.string().min(1).max(32), icon: SkillMcpIconSchema }).strict().optional(),
  display: SkillMcpDisplaySchema.default("step"),
  component: componentName.optional(),
  props: z.record(z.string(), jsonValue).optional(),
  /** Facts later calls' matchers of this skill read as `call.memory`; last write wins. */
  remember: z.record(z.string().min(1).max(200), jsonValue).optional(),
}).strict();
export type SkillMcpPresentation = z.infer<typeof SkillMcpPresentationSchema>;

/** One subscription's delivered events as an event matcher sees them; payloads are untrusted external data. */
export const SkillMcpEventBatchSchema = z.object({
  server: z.string(),
  event: z.string(),
  /** The subscription's arguments. */
  arguments: jsonValue,
  /** The subscription's title; null when it has none. */
  title: z.string().nullable(),
  events: z.array(z.object({ id: z.string(), at: z.string(), data: jsonValue }).strict()),
}).strict();
export type SkillMcpEventBatch = z.infer<typeof SkillMcpEventBatchSchema>;

export const SkillMcpEventPresentationSchema = z.object({
  /** Read after the batch's heading. */
  summary: z.array(SkillMcpPartSchema).max(32).default([]),
  /** The batch's icon; else its event's. */
  icon: SkillMcpIconSchema.optional(),
  /** Drawn in place of the events' payloads, given `{ ...props, batch }`. */
  component: componentName.optional(),
  props: z.record(z.string(), jsonValue).optional(),
}).strict();
export type SkillMcpEventPresentation = z.infer<typeof SkillMcpEventPresentationSchema>;

export type SkillMcpMatcherSubject = { kind: "call"; call: SkillMcpCall } | { kind: "events"; batch: SkillMcpEventBatch };

export const SkillMcpMatcherBundleSchema = z.object({
  skillPath: z.string().min(1),
  skillName: z.string().min(1),
  /** Changes exactly when the compiled code does. */
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
  code: z.string().min(1).max(SKILL_MCP_MATCHER_LIMITS.bundleChars),
}).strict();
export type SkillMcpMatcherBundle = z.infer<typeof SkillMcpMatcherBundleSchema>;

/** Every active skill's matcher outcome: a bundle when it compiled, else why not. */
export interface SkillMcpMatcherCompilation {
  bundles: SkillMcpMatcherBundle[];
  failures: { skillName: string; skillPath: string; message: string }[];
}
