/*
 * Exports:
 * - default VisAppServer: answer one fake app socket's requests from a VisWorld like the app server would, after the
 *   world's latency for sidebar changes, run requested reloads and pulls for a moment, keep transcript subscriptions
 *   quiet, republish observed queries whenever the world changes, and record every request the world does not model so
 *   a mockup can show its gaps.
 */
import type { WorkbenchAppRpcRequest } from "workbench-shared/http/workbench-app-rpc";
import { applyThreadSummariesPatch } from "workbench-shared/workbench/workspace/workspace-observation";
import type { WorkspaceTestSocket } from "../../workbench/app/workspace-client-fixture";
import type VisWorld from "./vis-world";

type Observe = Extract<WorkbenchAppRpcRequest, { method: "workspace/observe" }>;

const APP_PORT = {
  appOrigin: "http://127.0.0.1:4000", currentPort: 4000, editable: false, source: "random",
  stableOrigin: null, loopbackReachable: false, visOrigin: null,
};
const APP_SETTINGS = { appliedReactDevelopmentMode: false, requestedReactDevelopmentMode: false };
type TranscriptKind = Extract<WorkbenchAppRpcRequest, { method: "workspace/transcript" }>["params"]["kind"];
const TRANSCRIPT_ANSWERS: Partial<Record<TranscriptKind, object>> = {
  read: { snapshot: null }, subscribe: { subscribed: true }, unsubscribe: { unsubscribed: true }, report: { reported: true },
};
/** How long a fake reload runs at least, so its running state shows. */
const RELOAD_RUN_MS = 2_000;

export default class VisAppServer {
  private readonly observed = new Map<string, { request: Observe; revision: number }>();
  private readonly listeners = new Set<() => void>();
  private unhandled: readonly string[] = [];
  private appStateRevision = 1;
  private readonly stop: () => void;

  constructor(private readonly socket: WorkspaceTestSocket, private readonly world: VisWorld) {
    const stopRequests = socket.onRequest(request => { void this.answer(request); });
    const stopWorld = world.subscribe(() => this.republish());
    this.stop = () => { stopRequests(); stopWorld(); };
    // The socket may open before the server attaches; answer what it already sent.
    for (const request of socket.sent) void this.answer(request);
  }

  /** Every observed query hears the world's change, after the world's latency, as the app server would publish it. */
  private republish() {
    const publish = () => {
      for (const held of this.observed.values()) {
        const payload = this.world.observe(held.request.params.query);
        if (payload) void this.socket.observation(held.request, payload, ++held.revision);
      }
    };
    if (this.world.latencyMs) setTimeout(publish, this.world.latencyMs);
    else publish();
  }

  private later(answer: () => void) {
    if (this.world.latencyMs) setTimeout(answer, this.world.latencyMs);
    else answer();
  }

  /** Requests the world could not answer, as `method` or `workspace/observe kind`, each listed once. */
  getUnhandled = () => this.unhandled;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  dispose() { this.stop(); }

  private async answer(request: WorkbenchAppRpcRequest) {
    switch (request.method) {
      case "app/port/read": return this.socket.reply(request, APP_PORT);
      case "app/settings/read": return this.socket.reply(request, APP_SETTINGS);
      case "workspace/release": {
        this.observed.delete(request.params.subscriptionId);
        return this.socket.reply(request, {});
      }
      case "workspace/observe": {
        const payload = this.world.observe(request.params.query);
        if (!payload) return this.miss(request, `workspace/observe ${request.params.query.kind}`);
        this.observed.set(request.params.subscriptionId, { request, revision: 1 });
        return await this.socket.observation(request, payload);
      }
      // A changed query (a bigger settled page) answers after the roundtrip, as the app server would.
      case "workspace/retarget": return this.later(() => { void this.retarget(request); });
      case "workspace/command": return this.later(() => {
        const scope = request.params.scope;
        const result = this.world.command(request.params.method, request.params.params,
          scope?.kind === "folder" ? scope.location : null, scope?.kind === "installation" ? scope.daemonId ?? null : null);
        if (result) this.socket.reply(request, result);
        else this.miss(request, `workspace/command ${request.params.method}`);
      });
      case "app/state/mutate": return this.socket.reply(request, this.world.appState(++this.appStateRevision));
      case "app/availability/set": return this.later(() => {
        this.socket.reply(request, this.world.setUserAway(request.params.away));
      });
      case "workspace/thread/mutate": return this.later(() => {
        const result = this.world.command(request.params.method, { ...request.params }, null, null);
        if (result) this.socket.reply(request, result);
        else this.miss(request, `workspace/thread/mutate ${request.params.method}`);
      });
      case "workspace/thread/action": return this.later(() => {
        const accepted = this.world.threadAction(request.params.threadId, request.params.intent);
        this.socket.reply(request, { accepted });
      });
      case "workspace/layout": return this.later(() => {
        this.world.layout(request.params);
        const payload = this.world.observe({ kind: "presentation" });
        this.socket.reply(request, payload?.kind === "presentation" ? payload.data ?? {} : {});
      });
      case "app/reload/all":
      case "app/reload/scopes":
      case "app/update/pull": {
        const finish = this.world.startOperation(request.params.daemonId ?? null,
          request.method === "app/update/pull" ? { kind: "pull", reload: request.params.reload }
            : { kind: "reload", scopes: request.method === "app/reload/scopes" ? request.params.scopes : null });
        if (!finish) return this.miss(request, request.method);
        this.socket.reply(request, { admitted: true });
        return void setTimeout(finish, Math.max(this.world.latencyMs, RELOAD_RUN_MS));
      }
      // World threads keep no stored transcript: mockups draw theirs through ThreadPreview, so a subscription stays quiet.
      case "workspace/transcript": {
        const answer = TRANSCRIPT_ANSWERS[request.params.kind];
        return answer ? this.socket.reply(request, answer) : this.miss(request, `workspace/transcript ${request.params.kind}`);
      }
      default: return this.miss(request, request.method);
    }
  }

  private async retarget(request: Extract<WorkbenchAppRpcRequest, { method: "workspace/retarget" }>) {
    const held = this.observed.get(request.params.subscriptionId);
    if (!held) return this.miss(request, "workspace/retarget");
    const prior = held.request.params.query;
    const query = "query" in request.params ? request.params.query
      : prior.kind === "threadSummaries" ? { ...prior, threadIds: applyThreadSummariesPatch(prior.threadIds, request.params.patch) } : prior;
    const payload = this.world.observe(query);
    if (!payload) return this.miss(request, `workspace/retarget ${query.kind}`);
    held.revision++;
    held.request = { ...held.request, params: { ...held.request.params, query } };
    this.socket.reply(request, { revision: held.revision });
    await this.socket.observation(held.request, payload, held.revision);
  }

  private miss(request: WorkbenchAppRpcRequest, label: string) {
    this.socket.fail(request, `The vis world does not model ${label}.`);
    if (this.unhandled.includes(label)) return;
    this.unhandled = [...this.unhandled, label];
    for (const listener of [...this.listeners]) listener();
  }
}
