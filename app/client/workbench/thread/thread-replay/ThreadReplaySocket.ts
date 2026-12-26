/*
 * Exports:
 * - default ThreadReplaySocket: a WebSocket-shaped second connection to the app for a thread replay: requests and
 *   messages pass through, except the replayed thread's transcript (served by its ThreadReplaySource), its thread
 *   observation (carried with replayed status laid over it) and every write to threads or app state (refused).
 */
import { workbenchThreadActions } from "workbench-shared/workbench/thread/thread-actions";
import { ThreadRuntimeSchema, WorkbenchThreadSidebarEntrySchema } from "workbench-shared/workbench/thread/thread-state";
import { applyObservationWire, diffObservationValue, type ObservationDelta, type ObservationWire } from "workbench-shared/workbench/workspace/observation-patch";
import { workspaceObservationShape } from "workbench-shared/workbench/workspace/workspace-observation";
import type ThreadReplaySource from "./ThreadReplaySource";
import type { ReplayThreadFacts } from "./thread-replay-status";

type Message = Record<string, unknown>;

const THREAD_SHAPE = workspaceObservationShape("thread");
const REFUSED = new Set(["workspace/thread/action", "workspace/thread/mutate", "app/state/mutate"]);
const THREAD_ACTIONS: ReadonlySet<string> = new Set(Object.keys(workbenchThreadActions));

const isRecord = (value: unknown): value is Message => typeof value === "object" && value !== null && !Array.isArray(value);

/** One replayed thread observation: the app's value, and what the inner client was last sent. */
interface HeldObservation {
  generation: unknown;
  revision: number;
  sent: ObservationWire;
  wire: ObservationWire;
  /** The app's own facts, read once per value they arrived in. */
  final: { raw: unknown; facts: ReplayThreadFacts | null };
}

export default class ThreadReplaySocket extends EventTarget {
  readonly #real: WebSocket;
  readonly #threadId: string;
  readonly #source: ThreadReplaySource;
  readonly #observing = new Map<number, string>();
  readonly #held = new Map<string, HeldObservation>();
  readonly #transcripts = new Set<string>();
  readonly #stopSource: () => void;

  constructor(url: string, replay: { threadId: string; source: ThreadReplaySource }) {
    super();
    this.#threadId = replay.threadId;
    this.#source = replay.source;
    this.#real = new WebSocket(url);
    for (const type of ["open", "error"] as const) this.#real.addEventListener(type, () => this.dispatchEvent(new Event(type)));
    this.#real.addEventListener("close", event => {
      for (const id of this.#transcripts) this.#source.close(id);
      this.#stopSource();
      this.dispatchEvent(new CloseEvent("close", { code: event.code, reason: event.reason, wasClean: event.wasClean }));
    });
    this.#real.addEventListener("message", event => this.#receive(event.data));
    this.#stopSource = this.#source.subscribe(() => { for (const id of this.#held.keys()) this.#republish(id); });
  }

  get readyState() { return this.#real.readyState; }

  close(code?: number, reason?: string) { this.#real.close(code, reason); }

  send(text: string) {
    const message: unknown = JSON.parse(text);
    if (!isRecord(message) || typeof message.id !== "number" || typeof message.method !== "string") {
      this.#real.send(text);
      return;
    }
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    if (REFUSED.has(method) || (method === "workspace/command" && THREAD_ACTIONS.has(String(params.method)))) {
      this.#deliver({ id, error: { code: -32000, message: "A replay is read-only." } });
      return;
    }
    if (method === "workspace/transcript" && this.#answerTranscript(id, params)) return;
    if (method === "workspace/observe" && isRecord(params.query) && params.query.kind === "thread" && params.query.threadId === this.#threadId) {
      this.#observing.set(id, String(params.subscriptionId));
    }
    if (method === "workspace/release") this.#held.delete(String(params.subscriptionId));
    this.#real.send(text);
  }

  /** Serves the replayed thread's transcript requests; false passes the request to the app. */
  #answerTranscript(id: number, request: Message) {
    const kind = request.kind;
    const params = isRecord(request.params) ? request.params : {};
    const subscriptionId = String(params.subscriptionId ?? "");
    const source = this.#source;
    const reply = (result: object) => this.#deliver({ id, result });
    if (kind === "subscribe" && params.threadId === this.#threadId) {
      this.#transcripts.add(subscriptionId);
      reply({ subscribed: true });
      const credit = typeof params.initialItemCredit === "number" ? params.initialItemCredit : 40;
      queueMicrotask(() => source.open(subscriptionId, credit));
      return true;
    }
    if (kind === "read" && params.threadId === this.#threadId) {
      reply({ snapshot: source.read({
        turnIds: Array.isArray(params.turnIds) ? params.turnIds.map(String) : undefined,
        turnLimit: typeof params.turnLimit === "number" ? params.turnLimit : undefined,
      }) });
      return true;
    }
    if (!source.owns(subscriptionId)) return false;
    if (kind === "unsubscribe") {
      source.close(subscriptionId);
      this.#transcripts.delete(subscriptionId);
      reply({ unsubscribed: true });
    } else if (kind === "demand") {
      void source.demand(subscriptionId, typeof params.itemCredit === "number" ? params.itemCredit : 40).then(
        loadedTurnIds => reply({ demanded: true, loadedTurnIds }),
        (failure: unknown) => this.#deliver({ id, error: { code: -32000, message: failure instanceof Error ? failure.message : "Older turns could not be read." } }),
      );
    } else if (kind === "bodies") {
      reply({ snapshot: source.bodies(subscriptionId, Array.isArray(params.itemIds) ? params.itemIds.map(String) : []) });
    } else return false;
    return true;
  }

  #receive(data: unknown) {
    if (typeof data !== "string") return this.dispatchEvent(new MessageEvent("message", { data }));
    const message: unknown = JSON.parse(data);
    if (isRecord(message) && typeof message.id === "number" && this.#observing.has(message.id)) {
      const subscriptionId = this.#observing.get(message.id)!;
      this.#observing.delete(message.id);
      if (isRecord(message.result)) {
        const wire = message.result as ObservationWire;
        const held: HeldObservation = { generation: wire.generation, revision: Number(wire.revision), sent: wire, wire, final: { raw: null, facts: null } };
        this.#held.set(subscriptionId, held);
        held.sent = this.#overlay(held);
        return this.#deliver({ ...message, result: held.sent });
      }
    }
    if (isRecord(message) && message.kind === "workspaceDelta" && isRecord(message.delta)) {
      const held = this.#held.get(String(message.delta.subscriptionId));
      if (held && message.delta.generation === held.generation) {
        held.wire = applyObservationWire(held.wire, message.delta.delta as ObservationDelta, THREAD_SHAPE);
        return this.#republish(String(message.delta.subscriptionId));
      }
    }
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  /** Sends the inner client what replayed status changed, as a delta on what it was last sent. */
  #republish(subscriptionId: string) {
    const held = this.#held.get(subscriptionId);
    if (!held) return;
    const next = this.#overlay(held);
    const delta = diffObservationValue({ ...held.sent, revision: 0 }, { ...next, revision: 0 }, THREAD_SHAPE);
    if (!delta) return;
    held.sent = next;
    held.revision += 1;
    this.#deliver({ kind: "workspaceDelta", delta: {
      subscriptionId, generation: held.generation, kind: "thread", baseRevision: held.revision - 1, revision: held.revision, delta,
    } });
  }

  #overlay(held: HeldObservation): ObservationWire {
    const data = isRecord(held.wire.data) ? held.wire.data : null;
    const entries: unknown[] = Array.isArray(data?.entries) ? data.entries : [];
    const raw: unknown = entries.find(entry => isRecord(entry) && entry.threadId === this.#threadId);
    const runtime = isRecord(held.wire.runtime) ? held.wire.runtime : {};
    if (held.final.raw !== raw) {
      const entry = WorkbenchThreadSidebarEntrySchema.safeParse(raw);
      const facts = ThreadRuntimeSchema.safeParse(runtime[this.#threadId]);
      held.final = {
        raw,
        facts: entry.success && entry.data.entryKind !== "draft" ? { entry: entry.data, runtime: facts.success ? facts.data : undefined } : null,
      };
    }
    const final = held.final.facts;
    if (!data || !final) return { ...held.wire, revision: held.revision };
    const replayed = this.#source.status(final);
    return {
      ...held.wire,
      revision: held.revision,
      data: { ...data, entries: entries.map(entry => entry === raw ? replayed.entry : entry) },
      runtime: replayed.runtime ? { ...runtime, [this.#threadId]: replayed.runtime } : runtime,
    };
  }

  #deliver(value: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }

  /** The transcript stream the source sends, as the app would. */
  publish(subscriptionId: string, update: unknown) {
    if (!this.#transcripts.has(subscriptionId)) return;
    this.#deliver({ kind: "transcriptStream", data: { subscriptionId, update } });
  }
}
