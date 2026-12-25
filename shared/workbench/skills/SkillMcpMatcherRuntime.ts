/*
 * Exports:
 * - SkillMcpMatch: the first skill presentation for one call.
 * - SkillMcpEventMatch/SkillMcpEventMatchReport: the first skill presentation for one batch of delivered events, and every
 *   skill's outcome for it.
 * - readSkillMcpEventPresentation: hold an event matcher's serialized answer to its presentation contract.
 * - SkillMcpMatchFailure: why one skill's matcher could not answer.
 * - SkillMcpMatchReport: every skill's outcome for one call, for authoring tools.
 * - SkillMcpMatchOptions: each skill's memory and the call's item for one match.
 * - SkillMcpMatchers: what presenting calls needs from a thread's matchers, however they run.
 * - serializeSkillMcpCall: a call serialised once, then given each skill's own memory.
 * - readSkillMcpPresentation: hold a matcher's serialized answer to the presentation contract.
 * - default SkillMcpMatcherRuntime: run active skills' compiled MCP matchers synchronously inside QuickJS, each skill in
 *   its own runtime with a memory cap and a deadline on matcher code, apart from loading the call; the QuickJS module
 *   is injected by its platform loader.
 */
import { shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { z } from "workbench-shared/schema";
import { describeQuickJSError, guardQuickJSHost, isQuickJSRunaway } from "./quickjs-sandbox";
import {
  SKILL_MCP_MATCHER_LIMITS, SkillMcpEventPresentationSchema, SkillMcpPresentationSchema,
  type SkillMcpCall, type SkillMcpEventBatch, type SkillMcpEventPresentation, type SkillMcpMatcherBundle, type SkillMcpMemory,
  type SkillMcpPresentation,
} from "./skill-mcp-matcher-contract";

export interface SkillMcpMatch {
  skillName: string;
  skillPath: string;
  presentation: SkillMcpPresentation;
}

export interface SkillMcpEventMatch {
  skillName: string;
  skillPath: string;
  presentation: SkillMcpEventPresentation;
}

export interface SkillMcpEventMatchReport {
  match: SkillMcpEventMatch | null;
  failures: SkillMcpMatchFailure[];
}

export interface SkillMcpMatchFailure {
  skillName: string;
  skillPath: string;
  message: string;
}

export interface SkillMcpMatchReport {
  match: SkillMcpMatch | null;
  failures: SkillMcpMatchFailure[];
}

export interface SkillMcpMatchOptions {
  /** Each skill's memory by skill path; a skill without one reads an empty memory. */
  memory?: ReadonlyMap<string, SkillMcpMemory>;
  /** The call's item, for matchers that know calls by where they sit in a transcript. */
  identity?: object;
}

/** What presenting MCP calls needs from a thread's matchers: an identity for caching, and the first match for a call. */
export interface SkillMcpMatchers {
  /** Changes exactly when the matchers (or what they remember) do. */
  readonly key: string;
  match(call: SkillMcpCall, options?: SkillMcpMatchOptions): SkillMcpMatch | null;
  /** The first match for a batch of delivered events; event matchers read no memory. */
  matchEvents(batch: SkillMcpEventBatch): SkillMcpEventMatch | null;
}

const EMPTY_MEMORY: SkillMcpMemory = {};

/** The call as one skill's matchers read it, with that skill's memory; serialised once and extended per skill. */
export function serializeSkillMcpCall(call: SkillMcpCall) {
  const json = JSON.stringify(call);
  return (memory: SkillMcpMemory | undefined) => `${json.slice(0, -1)},"memory":${JSON.stringify(memory ?? EMPTY_MEMORY)}}`;
}

/**
 * Bundles assign their matchers here. The prelude splits a run in two, so loading the call (our parse of a possibly
 * large result) is timed apart from the matcher code the call deadline is for.
 */
const PRELUDE = `
;(() => {
  const exported = typeof __wbSkillMcpMatchers === "object" && __wbSkillMcpMatchers ? __wbSkillMcpMatchers.default : undefined;
  const matchers = Array.isArray(exported) ? exported : [exported];
  if (!matchers.length || matchers.some(matcher => typeof matcher !== "function")) {
    throw new Error("Each matcher file must default-export defineMcpMatcher(call => ...) or defineMcpEventMatcher(batch => ...).");
  }
  let loaded;
  globalThis.__wbLoad = input => { loaded = JSON.parse(input); };
  const first = events => () => {
    const input = loaded;
    loaded = undefined;
    for (const matcher of matchers) {
      if ((matcher.wbMatches === "events") !== events) continue;
      const presentation = matcher(input);
      if (presentation !== null && presentation !== undefined) return JSON.stringify(presentation);
    }
    return null;
  };
  globalThis.__wbMatch = first(false);
  globalThis.__wbMatchEvents = first(true);
})();`;

/** Runaway matchers (deadline, memory) stop answering for the runtime's life; ordinary throws fail only their call. */
type BundleState =
  | { kind: "unloaded" }
  | { kind: "ready"; runtime: QuickJSRuntime; context: QuickJSContext; load: QuickJSHandle; match: QuickJSHandle; matchEvents: QuickJSHandle }
  | { kind: "broken"; message: string };

type MatcherOutcome<Presentation> =
  | { kind: "none" } | { kind: "failed"; message: string } | { kind: "matched"; presentation: Presentation };

/** What a run asks a bundle: which of its matchers answer, and the contract their answer is held to. */
interface MatcherQuestion<Presentation> {
  handle: "match" | "matchEvents";
  read(serialized: string): Exclude<MatcherOutcome<Presentation>, { kind: "none" }>;
}

export default class SkillMcpMatcherRuntime implements SkillMcpMatchers {
  readonly key: string;
  readonly #module: QuickJSWASMModule;
  readonly #bundles: readonly SkillMcpMatcherBundle[];
  readonly #states: BundleState[];
  readonly #onFailure: ((failure: SkillMcpMatchFailure) => void) | undefined;
  readonly #reported = new Set<string>();
  #disposed = false;

  constructor(module: QuickJSWASMModule, bundles: readonly SkillMcpMatcherBundle[], options: {
    /** Called once per skill and message, so a broken matcher does not flood its reporter. */
    onFailure?: (failure: SkillMcpMatchFailure) => void;
  } = {}) {
    this.#module = module;
    this.#bundles = bundles;
    this.#states = bundles.map(() => ({ kind: "unloaded" }));
    this.#onFailure = options.onFailure;
    this.key = SkillMcpMatcherRuntime.keyOf(bundles);
  }

  /** The key a runtime over these bundles would have, so callers can keep an equivalent runtime. */
  static keyOf(bundles: readonly SkillMcpMatcherBundle[]) {
    return bundles.map(bundle => `${bundle.skillPath}@${bundle.revision}`).join("|");
  }

  get size() { return this.#bundles.length; }

  /** The first active skill presenting this call, or null when none does or every matcher failed. */
  match(call: SkillMcpCall, options: SkillMcpMatchOptions = {}): SkillMcpMatch | null {
    return this.report(call, options).match;
  }

  /** Every skill's outcome for a call up to the first match. */
  report(call: SkillMcpCall, { memory }: SkillMcpMatchOptions = {}): SkillMcpMatchReport {
    const input = serializeSkillMcpCall(call);
    return this.#ask(CALL_QUESTION, bundle => input(memory?.get(bundle.skillPath)));
  }

  /** The first active skill presenting this batch of events, or null when none does or every matcher failed. */
  matchEvents(batch: SkillMcpEventBatch): SkillMcpEventMatch | null {
    return this.reportEvents(batch).match;
  }

  /** Every skill's outcome for a batch of events up to the first match. */
  reportEvents(batch: SkillMcpEventBatch): SkillMcpEventMatchReport {
    const input = JSON.stringify(batch);
    return this.#ask(EVENTS_QUESTION, () => input);
  }

  /** Every skill's outcome up to the first match; a disposed runtime (replaced while a render still held it) presents nothing. */
  #ask<Presentation>(question: MatcherQuestion<Presentation>, input: (bundle: SkillMcpMatcherBundle) => string): {
    failures: SkillMcpMatchFailure[];
    match: { skillName: string; skillPath: string; presentation: Presentation } | null;
  } {
    const failures: SkillMcpMatchFailure[] = [];
    if (this.#disposed) return { failures, match: null };
    for (const [index, bundle] of this.#bundles.entries()) {
      const outcome = this.#run(index, input(bundle), question);
      if (outcome.kind === "none") continue;
      if (outcome.kind === "failed") {
        const failure = { skillName: bundle.skillName, skillPath: bundle.skillPath, message: outcome.message };
        failures.push(failure);
        this.#report(failure);
        continue;
      }
      return { failures, match: { skillName: bundle.skillName, skillPath: bundle.skillPath, presentation: outcome.presentation } };
    }
    return { failures, match: null };
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const state of this.#states) {
      if (state.kind !== "ready") continue;
      SkillMcpMatcherRuntime.#release(state);
    }
  }

  static #release(state: Extract<BundleState, { kind: "ready" }>) {
    state.load.dispose(); state.match.dispose(); state.matchEvents.dispose(); state.context.dispose(); state.runtime.dispose();
  }

  #report(failure: SkillMcpMatchFailure) {
    const key = `${failure.skillPath}\0${failure.message}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.#onFailure?.(failure);
  }

  /** Its runtime is dropped undisposed: see guardQuickJSHost. */
  #crash(index: number, reason: string) {
    const broken = { kind: "broken" as const, message: `Matcher crashed: ${reason}` };
    this.#states[index] = broken;
    return broken;
  }

  #load(index: number): Extract<BundleState, { kind: "ready" | "broken" }> {
    const state = this.#states[index]!;
    if (state.kind !== "unloaded") return state;
    const runtime = this.#module.newRuntime();
    runtime.setMemoryLimit(SKILL_MCP_MATCHER_LIMITS.memoryBytes);
    runtime.setMaxStackSize(SKILL_MCP_MATCHER_LIMITS.stackBytes);
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + SKILL_MCP_MATCHER_LIMITS.loadDeadlineMs));
    const context = runtime.newContext();
    const guarded = guardQuickJSHost(() => context.evalCode(`${this.#bundles[index]!.code}\n${PRELUDE}`, "skill-mcp-matchers.js"));
    if ("crashed" in guarded) return this.#crash(index, guarded.crashed);
    const evaluated = guarded.value;
    let next: Extract<BundleState, { kind: "ready" | "broken" }>;
    if (evaluated.error) {
      next = { kind: "broken", message: `Matcher failed to load: ${describeQuickJSError(context, evaluated.error)}` };
      evaluated.error.dispose();
    } else {
      evaluated.value.dispose();
      next = {
        kind: "ready", runtime, context,
        load: context.getProp(context.global, "__wbLoad"),
        match: context.getProp(context.global, "__wbMatch"),
        matchEvents: context.getProp(context.global, "__wbMatchEvents"),
      };
    }
    if (next.kind === "broken") { context.dispose(); runtime.dispose(); }
    this.#states[index] = next;
    return next;
  }

  #run<Presentation>(index: number, input: string, question: MatcherQuestion<Presentation>): MatcherOutcome<Presentation> {
    const state = this.#load(index);
    if (state.kind === "broken") return { kind: "failed", message: state.message };
    const { context, runtime } = state;
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + SKILL_MCP_MATCHER_LIMITS.callInputDeadlineMs));
    const argument = context.newString(input);
    const guardedLoad = guardQuickJSHost(() => context.callFunction(state.load, context.undefined, argument));
    if ("crashed" in guardedLoad) return { kind: "failed", message: this.#crash(index, guardedLoad.crashed).message };
    const loaded = guardedLoad.value;
    argument.dispose();
    if (loaded.error) {
      const message = describeQuickJSError(context, loaded.error);
      loaded.error.dispose();
      return { kind: "failed", message: `Call could not be loaded for this matcher: ${message}` };
    }
    loaded.value.dispose();
    const deadline = Date.now() + SKILL_MCP_MATCHER_LIMITS.callDeadlineMs;
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
    const guardedMatch = guardQuickJSHost(() => context.callFunction(state[question.handle], context.undefined));
    if ("crashed" in guardedMatch) return { kind: "failed", message: this.#crash(index, guardedMatch.crashed).message };
    const called = guardedMatch.value;
    if (called.error) {
      const message = describeQuickJSError(context, called.error);
      called.error.dispose();
      if (isQuickJSRunaway(message, deadline)) {
        const reason = Date.now() >= deadline ? `took longer than ${SKILL_MCP_MATCHER_LIMITS.callDeadlineMs}ms` : message;
        const broken = { kind: "broken" as const, message: `Matcher stopped: ${reason}` };
        SkillMcpMatcherRuntime.#release(state);
        this.#states[index] = broken;
        return { kind: "failed", message: broken.message };
      }
      return { kind: "failed", message: `Matcher threw: ${message}` };
    }
    const value: unknown = context.dump(called.value);
    called.value.dispose();
    if (value === null || value === undefined) return { kind: "none" };
    if (typeof value !== "string") return { kind: "failed", message: "Matcher output must be JSON-serializable." };
    return question.read(value);
  }
}

function readOutput<Presentation>(schema: z.ZodType<Presentation>, serialized: string): Exclude<MatcherOutcome<Presentation>, { kind: "none" }> {
  if (serialized.length > SKILL_MCP_MATCHER_LIMITS.outputChars) {
    return { kind: "failed", message: `Matcher output is over ${SKILL_MCP_MATCHER_LIMITS.outputChars} characters.` };
  }
  const parsed = schema.safeParse(JSON.parse(serialized));
  if (!parsed.success) return { kind: "failed", message: `Matcher output is invalid:\n${z.prettifyError(parsed.error)}` };
  return { kind: "matched", presentation: parsed.data };
}

/** A matcher's serialized answer held to the presentation contract, however the matcher ran. */
export function readSkillMcpPresentation(serialized: string) {
  return readOutput<SkillMcpPresentation>(SkillMcpPresentationSchema, serialized);
}

/** An event matcher's serialized answer held to its presentation contract, however the matcher ran. */
export function readSkillMcpEventPresentation(serialized: string) {
  return readOutput<SkillMcpEventPresentation>(SkillMcpEventPresentationSchema, serialized);
}

const CALL_QUESTION: MatcherQuestion<SkillMcpPresentation> = { handle: "match", read: readSkillMcpPresentation };
const EVENTS_QUESTION: MatcherQuestion<SkillMcpEventPresentation> = { handle: "matchEvents", read: readSkillMcpEventPresentation };
