/*
 * Exports:
 * - WorkbenchVisRequestSchema: validate a managed caller's vis session, check (with its control overrides, colour scheme,
 *   user's-eye view and, for screenshots, stories), component markup check or MCP matcher check.
 * - visMatchSubject: the sample call or batch of delivered events a matcher check asks about.
 * - visCheckView: a check request's view for the vis page: overrides as the JSON text it holds, colour scheme, user's eye, stories.
 * - WORKBENCH_VIS_COMMANDS: `wb vis start|end|read|snapshot|screenshot|test|match`, deferred: most threads never use vis, so
 *   its tools stay out of every thread's preloaded MCP list and the /vis and skill-extensions skills teach them when needed.
 */
import { z } from "workbench-shared/schema";
import {
  VIS_MAX_CONTROL_VALUE_LENGTH, VisColorSchemeSchema, VisControlIdSchema, VisControlsSchema, type VisCheckView, type VisColorScheme,
} from "workbench-shared/workbench/vis/vis-contract";
import type { SkillMcpMatcherSubject } from "workbench-shared/workbench/skills/skill-mcp-matcher-contract";
import { WorkbenchAgentCommandFlags, WorkbenchCommandArgumentError, preservePowerShellTrailingPaths } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const visPath = z.string().trim().min(1).max(1_000);
const caller = { cwd: z.string().trim().min(1), threadId: z.string().trim().min(1) };
const visProject = z.string().trim().min(1).max(1_000);
type VisAction = "start" | "end" | "read" | "snapshot" | "screenshot";
const markup = z.string().trim().min(1).max(16_000);
const json = z.json();
const MATCH_STATUSES = ["inProgress", "completed", "failed"] as const;
const matchName = z.string().trim().min(1).max(200);
const matchFields = {
  server: matchName,
  tool: matchName.optional().describe("The sample call's tool; give this or event."),
  arguments: json.optional().describe("The call's arguments, or the subscription's."),
  result: json.optional(),
  status: z.enum(MATCH_STATUSES).optional(),
  error: z.string().max(4_000).optional(),
  keep: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).optional(),
  event: matchName.optional().describe("The sample subscription's event, for event matchers."),
  title: z.string().trim().min(1).max(200).optional().describe("The sample subscription's title."),
  events: z.array(z.object({ id: z.string().min(1).optional(), at: z.string().min(1).optional(), data: json }).strict()).min(1).max(100).optional()
    .describe("With event: the delivered events, oldest first; id and at default to the event's place and now."),
};
type MatchInput = z.infer<z.ZodObject<typeof matchFields>>;
const CALL_ONLY = ["result", "status", "error", "keep"] as const;
/** One sample: a call (its tool and outcome), or a subscription's delivered events (its event, title and events). */
function isOneSample(input: MatchInput) {
  return input.event === undefined
    ? input.tool !== undefined && input.title === undefined && input.events === undefined
    : input.tool === undefined && input.events !== undefined && CALL_ONLY.every(field => input[field] === undefined);
}
const ONE_SAMPLE = "Give tool with a call's fields, or event with events (and title).";
/**
 * A sample call or batch of events as a matcher would see it; omitted outcome fields read as a completed call with no result.
 */
const matchInputSchema = z.object(matchFields).strict().refine(isOneSample, ONE_SAMPLE);

/** The call or batch of events a match request samples. */
export function visMatchSubject(input: MatchInput): SkillMcpMatcherSubject {
  if (input.event !== undefined) {
    const now = new Date().toISOString();
    return { kind: "events", batch: {
      server: input.server, event: input.event, arguments: input.arguments ?? {}, title: input.title ?? null,
      events: (input.events ?? []).map((event, index) => ({ id: event.id ?? String(index + 1), at: event.at ?? now, data: event.data })),
    } };
  }
  return { kind: "call", call: {
    server: input.server, tool: input.tool ?? "", arguments: input.arguments ?? {}, keep: input.keep ?? null,
    status: input.status ?? "completed", error: input.error ?? null, result: input.result ?? null,
  } };
}
/** One check's control values (by control id, as the page would set them), colour scheme, user's-eye view and stories. */
const checkView = {
  controls: z.record(VisControlIdSchema, json).optional(),
  colorScheme: VisColorSchemeSchema.optional(),
  asUser: z.boolean().optional(),
};
const screenshotView = { ...checkView, stories: z.array(z.string().trim().min(1).max(200)).min(1).max(50).optional() };
export const WorkbenchVisRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["start", "end", "read"]), path: visPath, project: visProject.optional(), ...caller }).strict(),
  z.object({ action: z.literal("snapshot"), path: visPath, ...checkView, ...caller }).strict(),
  z.object({ action: z.literal("screenshot"), path: visPath, ...screenshotView, ...caller }).strict(),
  z.object({ action: z.literal("test"), markup, ...caller }).strict(),
  z.object({ ...matchFields, action: z.literal("match"), ...caller }).strict().refine(isOneSample, ONE_SAMPLE),
]);

const inputSchema = z.object({ path: visPath }).strict();
const checkInputSchemas = {
  snapshot: z.object({ path: visPath, ...checkView }).strict(),
  screenshot: z.object({ path: visPath, ...screenshotView }).strict(),
};

/** The page-ready view of a check: each control value as the JSON text the bridge holds. */
export function visCheckView({ asUser, controls, colorScheme, stories }: {
  asUser?: boolean; controls?: Record<string, unknown>; colorScheme?: VisColorScheme; stories?: readonly string[];
}): VisCheckView {
  const texts = controls ? VisControlsSchema.safeParse(Object.fromEntries(Object.entries(controls).map(([id, value]) => [id, JSON.stringify(value)]))) : null;
  if (texts && !texts.success) throw new Error(`Each control value must be JSON of at most ${VIS_MAX_CONTROL_VALUE_LENGTH} characters.`);
  return {
    ...(texts ? { controls: texts.data } : {}), ...(colorScheme ? { colorScheme } : {}), ...(asUser ? { asUser } : {}),
    ...(stories?.length ? { stories } : {}),
  };
}
const startInputSchema = z.object({ path: visPath, project: visProject.optional() }).strict();
const testInputSchema = z.object({ markup }).strict();

const JSON_FLAGS = { "--arguments-json": "arguments", "--result-json": "result", "--events-json": "events" } as const;

function parseJsonFlag(flags: WorkbenchAgentCommandFlags, name: keyof typeof JSON_FLAGS) {
  const value = flags.optional(name);
  if (value === null) return {};
  try { return { [JSON_FLAGS[name]]: JSON.parse(value) as unknown }; }
  catch { throw new WorkbenchCommandArgumentError("unexpectedArgument", name, `${name} must be JSON.`); }
}

function parseMatch(args: readonly string[]) {
  const values = ["--server", "--tool", "--event", "--title", "--events-json", "--arguments-json", "--result-json", "--status", "--error", "--keep"];
  const flags = new WorkbenchAgentCommandFlags([...args], { values });
  const status = MATCH_STATUSES.find(known => known === flags.optional("--status")) ?? null;
  if (status === null && flags.optional("--status") !== null) {
    throw new WorkbenchCommandArgumentError("unexpectedArgument", "--status", `--status must be one of ${MATCH_STATUSES.join(", ")}.`);
  }
  const text = (name: string, key: string) => {
    const value = flags.optional(name);
    return value ? { [key]: value } : {};
  };
  return {
    server: flags.required("--server"), ...text("--tool", "tool"), ...text("--event", "event"), ...text("--title", "title"),
    ...parseJsonFlag(flags, "--arguments-json"), ...parseJsonFlag(flags, "--result-json"), ...parseJsonFlag(flags, "--events-json"),
    ...status ? { status } : {}, ...text("--error", "error"), ...text("--keep", "keep"),
  };
}

function parsePath(args: readonly string[]) {
  const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths([...args], { values: [] }), { trailing: true });
  if (flags.trailing.length !== 1) throw new WorkbenchCommandArgumentError("missingArgument", "<path>", "Name exactly one vis file.");
  return { path: flags.trailing[0]! };
}

function parseStart(args: readonly string[]) {
  const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths([...args], { values: ["--project"] }), { trailing: true, values: ["--project"] });
  if (flags.trailing.length !== 1) throw new WorkbenchCommandArgumentError("missingArgument", "<path>", "Name exactly one vis file.");
  const project = flags.optional("--project");
  return { path: flags.trailing[0]!, ...(project ? { project } : {}) };
}

function parseCheck(args: readonly string[], action: "snapshot" | "screenshot") {
  const values = ["--controls-json", "--color-scheme", ...action === "screenshot" ? ["--story"] : []];
  const boolean = ["--as-user"];
  const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths([...args], { boolean, values }), { boolean, trailing: true, values });
  if (flags.trailing.length !== 1) throw new WorkbenchCommandArgumentError("missingArgument", "<path>", "Name exactly one vis file.");
  const scheme = flags.optional("--color-scheme");
  const colorScheme = VisColorSchemeSchema.safeParse(scheme);
  if (scheme !== null && !colorScheme.success) {
    throw new WorkbenchCommandArgumentError("unexpectedArgument", "--color-scheme", "--color-scheme must be light or dark.");
  }
  const controlsJson = flags.optional("--controls-json");
  let controls: unknown;
  try { controls = controlsJson === null ? undefined : JSON.parse(controlsJson); }
  catch { throw new WorkbenchCommandArgumentError("unexpectedArgument", "--controls-json", "--controls-json must be JSON."); }
  if (controls !== undefined && (typeof controls !== "object" || controls === null || Array.isArray(controls))) {
    throw new WorkbenchCommandArgumentError("unexpectedArgument", "--controls-json", "--controls-json must be an object of control id to value.");
  }
  const stories = flags.repeated("--story");
  return {
    path: flags.trailing[0]!,
    ...(controls ? { controls: controls as Record<string, z.infer<typeof json>> } : {}),
    ...(colorScheme.success ? { colorScheme: colorScheme.data } : {}),
    ...(flags.has("--as-user") ? { asUser: true } : {}),
    ...(stories.length ? { stories } : {}),
  };
}

const CHECK_VIEW = "Shows the user's control picks unless `controls` replaces some (by control id, this check only, never the user's); "
  + "`asUser` keeps transcript previews collapsed as the user sees them instead of opening every body.";

function checkCommand(action: "snapshot" | "screenshot", description: string) {
  return defineWorkbenchAgentCommand({
    words: ["vis", action],
    usage: action === "screenshot"
      ? "wb vis screenshot [--controls-json <json>] [--color-scheme <light|dark>] [--as-user] [--story <id-or-title>]... <path>"
      : "wb vis snapshot [--controls-json <json>] [--color-scheme <light|dark>] [--as-user] <path>",
    description,
    effects: { readOnly: true },
    helpGroups: ["vis"],
    mcpDeferred: true,
    mcpWorkdir: true,
    inputSchema: checkInputSchemas[action],
    parseCliArgs: args => parseCheck(args, action),
    buildRequest: (input, context) => postWorkbenchAgentCommand("/internal/vis", { action, ...input, ...managedWorkbenchAgentCommandBody(context) }),
  });
}

function visCommand(action: Exclude<VisAction, "start" | "snapshot" | "screenshot">, description: string, readOnly: boolean) {
  return defineWorkbenchAgentCommand({
    words: ["vis", action],
    usage: `wb vis ${action} <path>`,
    description,
    effects: { readOnly },
    helpGroups: ["vis"],
    mcpDeferred: true,
    mcpWorkdir: true,
    inputSchema,
    parseCliArgs: parsePath,
    buildRequest: (input, context) => postWorkbenchAgentCommand("/internal/vis", { action, ...input, ...managedWorkbenchAgentCommandBody(context) }),
  });
}

const start = defineWorkbenchAgentCommand({
  words: ["vis", "start"],
  usage: "wb vis start [--project <.|folder|kit>] <path>",
  description: "Show an .html, .svg, .tsx or .jsx file live to the user until you end it; snapshots it now. Load the /vis skill first.",
  effects: { readOnly: false },
  helpGroups: ["vis"],
  mcpDeferred: true,
  mcpWorkdir: true,
  inputSchema: startInputSchema,
  parseCliArgs: parseStart,
  buildRequest: (input, context) => postWorkbenchAgentCommand("/internal/vis", { action: "start", ...input, ...managedWorkbenchAgentCommandBody(context) }),
});

const test = defineWorkbenchAgentCommand({
  words: ["vis", "test"],
  usage: "wb vis test --markup <markup>",
  description: "Test active skill component markup and receive a screenshot or error.",
  effects: { readOnly: true },
  helpGroups: ["vis"],
  mcpDeferred: true,
  mcpWorkdir: true,
  inputSchema: testInputSchema,
  parseCliArgs: args => ({ markup: new WorkbenchAgentCommandFlags([...args], { values: ["--markup"] }).required("--markup") }),
  buildRequest: (input, context) => postWorkbenchAgentCommand("/internal/vis", { action: "test", ...input, ...managedWorkbenchAgentCommandBody(context) }),
});

const match = defineWorkbenchAgentCommand({
  words: ["vis", "match"],
  usage: "wb vis match --server <server> (--tool <tool> [--result-json <json>] [--status completed|failed|inProgress] [--error <text>] [--keep <name>] | --event <event> --events-json <json> [--title <title>]) [--arguments-json <json>]",
  description: "Test active skills' MCP matchers on a sample call or a subscription's delivered events: how it would draw, and a screenshot of its component.",
  effects: { readOnly: true },
  helpGroups: ["vis"],
  mcpDeferred: true,
  mcpWorkdir: true,
  inputSchema: matchInputSchema,
  parseCliArgs: parseMatch,
  buildRequest: (input, context) => postWorkbenchAgentCommand("/internal/vis", { action: "match", ...input, ...managedWorkbenchAgentCommandBody(context) }),
});

export const WORKBENCH_VIS_COMMANDS = [
  start,
  test,
  match,
  visCommand("end", "End a live vis session and snapshot its final content.", false),
  visCommand("read", "Read a vis file's synced control state (tab picks and other controls the user set), by control id. On a live session it first loads the page and drops stored state the page no longer reads.", true),
  checkCommand("snapshot", `Accessibility snapshot of a live vis's latest render, every story stacked, from its headless browser, once any rebuild finishes and the page settles; notes a failed build or a page still changing. \`colorScheme\` emulates light or dark. ${CHECK_VIEW}`),
  checkCommand("screenshot", "Screenshots of a live vis's latest render, from its headless browser, once any rebuild finishes and it settles: per Story and colour scheme, one sheet of frames showing it as picked, then under each other option of its questions and each other view (its states, or its demo). "
    + "`stories` (ids or titles) and `colorScheme` narrow the sheets; a page without Stories is one whole-page image. Notes a failed build, frames still changing or taller than the frame. The images are sent to you. "
    + CHECK_VIEW),
] as const;
