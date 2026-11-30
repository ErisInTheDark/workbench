/*
 * Exports:
 * - WorkbenchInstructionPin: what one instruction build delivered: base layers with the prefix fingerprint, or activated skills' layers.
 * - WorkbenchThreadInstructionPinsPorts: storage, a content fingerprint of the tools a prefix's audience is served, and a rebuild of a stored prefix.
 * - PinnedInstructions: one thread's validated pins; skills keyed by comparable path.
 * - PinnedSkills: a thread's frozen skill list, what the agent was last told, and whether compaction asked for a refreeze.
 * - comparableSkillPath: the key a skill's pinned layer is stored and found under.
 * - default WorkbenchThreadInstructionPins: own what instructions each thread was last given (and the input that rebuilds them), what its current context was told since
 *   (skills and revealed tools) until a fresh session forgets it, and whether its next prefix would differ.
 */
import path from "node:path";
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import { z } from "workbench-shared/schema";
import type {
  StoredThreadInstructionOverlays, ThreadInstructionOverlayCommand,
} from "../database/thread-state/WorkbenchThreadInstructionOverlayStore";
import type { WorkbenchSkillCatalogEntry } from "../lib/workbench-library";
import {
  WorkbenchInstructionOverlaysSchema, type WorkbenchInstructionOverlays,
} from "../lib/workbench/instructions/instruction-overlay-catalogue";
import {
  WorkbenchInstructionPrefixContextSchema, type WorkbenchInstructionPrefix, type WorkbenchInstructionPrefixContext, type WorkbenchSkillLayer,
} from "../lib/workbench/instructions/WorkbenchPromptFiles";

export type WorkbenchInstructionPin =
  | { base: readonly WorkbenchInstructionOverlays[]; prefix: WorkbenchInstructionPrefix | null }
  | { skills: readonly WorkbenchSkillLayer[] };

export interface WorkbenchThreadInstructionPinsPorts {
  execute(command: ThreadInstructionOverlayCommand): Promise<StoredThreadInstructionOverlays | null>;
  /** Hash of the tool specs this input's audience is served now; tools are part of every provider's prefix. */
  readToolFingerprint(context: WorkbenchInstructionPrefixContext): Promise<string>;
  /** The hash a build from this input would deliver now. */
  rebuildPrefixHash(context: WorkbenchInstructionPrefixContext): Promise<string>;
  now?: () => number;
  log?: ProcessLogPort;
}

export interface PinnedInstructions {
  base: WorkbenchInstructionOverlays[] | null;
  skills: ReadonlyMap<string, WorkbenchInstructionOverlays>;
}

/** A thread's skill list as its prefix froze it, and as the agent was last told it. */
export interface PinnedSkills {
  frozen: readonly WorkbenchSkillCatalogEntry[];
  known: readonly WorkbenchSkillCatalogEntry[];
  /** Compaction asked the next build to freeze the list again. */
  refreeze: boolean;
}

const SkillEntriesSchema = WorkbenchInstructionPrefixContextSchema.shape.skills.unwrap();

/**
 * Absent toolHash: tools were unreadable at pin time, or the pin predates fingerprints; only instructions are compared.
 * Absent knownSkills: the agent knows exactly the frozen list.
 */
const StoredPrefixSchema = z.object({
  hash: z.string().min(1),
  toolHash: z.string().min(1).optional(),
  context: WorkbenchInstructionPrefixContextSchema,
  knownSkills: SkillEntriesSchema.optional(),
  refreezeSkills: z.boolean().optional(),
  revealedTools: z.array(z.string()).optional(),
});
const PinnedBaseSchema = WorkbenchInstructionOverlaysSchema.array();

export function comparableSkillPath(value: string) {
  return path.resolve(value).replaceAll("\\", "/").toLowerCase();
}

export default class WorkbenchThreadInstructionPins {
  /** Threads whose current pinned prefix was found stale; a new base pin is a new prefix, so it forgets. */
  readonly #stale = new Set<string>();

  constructor(private readonly ports: WorkbenchThreadInstructionPinsPorts) {}

  /** Builders report what they delivered; a failed pin only leaves this thread on current files, so it never fails the build. */
  async pin(threadId: string, pin: WorkbenchInstructionPin) {
    const at = (this.ports.now ?? Date.now)();
    try {
      if ("base" in pin) {
        this.#stale.delete(threadId);
        await this.ports.execute({
          kind: "pinBase", threadId, layers: pin.base, at,
          prefix: pin.prefix ? { ...pin.prefix, toolHash: await this.#readToolHash(threadId, pin.prefix.context) } : null,
        });
      } else {
        await this.ports.execute({
          kind: "pinSkills", threadId, at,
          skills: Object.fromEntries(pin.skills.map(skill => [comparableSkillPath(skill.path), skill.layer])),
        });
      }
    } catch (error) {
      this.#fail(threadId, "instruction pin", error);
    }
  }

  /** Pieces stored in a shape this daemon no longer reads come back absent, so callers fall back to current files. */
  async read(threadId: string): Promise<PinnedInstructions> {
    const stored = await this.ports.execute({ kind: "read", threadId });
    const base = PinnedBaseSchema.safeParse(stored?.base);
    const skills = new Map<string, WorkbenchInstructionOverlays>();
    for (const [key, value] of Object.entries(stored?.skills ?? {})) {
      const layer = WorkbenchInstructionOverlaysSchema.safeParse(value);
      if (layer.success) skills.set(key, layer.data);
    }
    return { base: base.success ? base.data : null, skills };
  }

  /** The prefix the thread was last given and the input that rebuilds it; null when never pinned or stored in a shape no longer read. */
  async readPrefix(threadId: string): Promise<WorkbenchInstructionPrefix | null> {
    const stored = StoredPrefixSchema.safeParse((await this.ports.execute({ kind: "read", threadId }))?.prefix);
    return stored.success ? { hash: stored.data.hash, context: stored.data.context } : null;
  }

  /** Null when the thread has no prefix that froze a skill list, or it cannot be read; such threads list current skills. */
  async readSkills(threadId: string): Promise<PinnedSkills | null> {
    try {
      const stored = StoredPrefixSchema.safeParse((await this.ports.execute({ kind: "read", threadId }))?.prefix);
      const frozen = stored.success ? stored.data.context.skills : undefined;
      if (!stored.success || !frozen) return null;
      return { frozen, known: stored.data.knownSkills ?? frozen, refreeze: stored.data.refreezeSkills ?? false };
    } catch (error) {
      this.#fail(threadId, "pinned skills read", error);
      return null;
    }
  }

  async noteSkills(threadId: string, skills: readonly WorkbenchSkillCatalogEntry[]) {
    await this.ports.execute({ kind: "noteSkills", threadId, skills, at: (this.ports.now ?? Date.now)() });
  }

  /** A fresh session holds nothing earlier: its next build lists current skills, and no tool has been revealed to it. */
  async startFreshContext(threadId: string) {
    await this.ports.execute({ kind: "freshContext", threadId, at: (this.ports.now ?? Date.now)() });
  }

  /** Tools revealed to the thread's current context; empty when unreadable, so a failed read only reveals again. */
  async readRevealedTools(threadId: string): Promise<readonly string[]> {
    try {
      const stored = StoredPrefixSchema.safeParse((await this.ports.execute({ kind: "read", threadId }))?.prefix);
      return stored.success ? stored.data.revealedTools ?? [] : [];
    } catch (error) {
      this.#fail(threadId, "revealed tools read", error);
      return [];
    }
  }

  async noteRevealedTools(threadId: string, tools: readonly string[]) {
    await this.ports.execute({ kind: "noteRevealedTools", threadId, tools, at: (this.ports.now ?? Date.now)() });
  }

  /** Remembered from the last exact check of the current pin; never rebuilds. */
  knownPrefixStale(threadId: string) {
    return this.#stale.has(threadId);
  }

  /**
   * Exact: the stored input's audience is now served different tool specs, or rebuilding it hashes differently. Threads never
   * pinned, and failed reads, count as fresh, so nothing compacts on a guess.
   */
  async prefixStale(threadId: string) {
    if (this.#stale.has(threadId)) return true;
    const stored = StoredPrefixSchema.safeParse((await this.ports.execute({ kind: "read", threadId }))?.prefix);
    if (!stored.success) return false;
    const { context, hash, toolHash } = stored.data;
    let stale: boolean;
    try {
      stale = (toolHash !== undefined && await this.ports.readToolFingerprint(context) !== toolHash)
        || await this.ports.rebuildPrefixHash(context) !== hash;
    } catch (error) {
      this.#fail(threadId, "prefix staleness check", error);
      return false;
    }
    if (stale) this.#stale.add(threadId);
    return stale;
  }

  async #readToolHash(threadId: string, context: WorkbenchInstructionPrefixContext) {
    try {
      return await this.ports.readToolFingerprint(context);
    } catch (error) {
      this.#fail(threadId, "tool fingerprint", error);
      return undefined;
    }
  }

  #fail(threadId: string, step: string, error: unknown) {
    (this.ports.log ?? logProcess)({ source: "THREAD", subject: `${threadId} ${step}`, status: "failed", error });
  }
}
