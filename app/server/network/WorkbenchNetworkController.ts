/*
 * Exports:
 * - WorkbenchNetworkLaunch: browser launch URL with the connection mode that chose it.
 * - default WorkbenchNetworkController: own app settings handoff, the browser launch URL and a private service session, relaunching a lost host while the app runs; isolated multi-daemon scenarios add their loopback peer daemons.
 */
import {
  WorkbenchNetworkActionSchema, workbenchNetworkMode,
  WorkbenchNetworkModeSchema, type WorkbenchNetworkAction, type WorkbenchNetworkConfiguration,
  type WorkbenchNetworkResult, type WorkbenchNetworkRuntime, type WorkbenchNetworkSnapshot, type WorkbenchNetworkSettings,
} from "workbench-shared/http/workbench-network";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import WorkbenchServiceClient from "workbench-shared/process/WorkbenchServiceClient";
import type { WorkbenchServiceIntent } from "workbench-shared/process/WorkbenchServiceClient";
import { assertAppTailnetPort } from "workbench-shared/http/workbench-daemon-endpoint";
import type { WorkbenchDaemonDiscovery, WorkbenchDaemonIdentity } from "workbench-shared/http/workbench-daemon-discovery";
import type { WorkbenchAppPortControl } from "../WorkbenchApp.ts";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import detectHostCertificatePlatform from "workbench-shared/network/host-certificate-platform";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import { z } from "workbench-shared/schema";

export interface WorkbenchNetworkLaunch { url: string; mode: z.infer<typeof WorkbenchNetworkModeSchema> | null }
type SettingsCaller = { deviceNodeId: string | null; origin: string };
type ServiceClient = Pick<WorkbenchServiceClient, "start" | "close" | "reconnect" | "request" | "subscribe" | "getSnapshot">;
/** Delays before each further relaunch attempt after a failed one; the last repeats while the app stays open. */
const RELAUNCH_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

/**
 * Isolated multi-daemon scenarios have no tailnet, so `pnpm test:daemons` names its peer daemons' loopback endpoints here,
 * the same way scenario-only fake model endpoints are configured. Nothing else sets it.
 */
const SCENARIO_PEERS: WorkbenchDaemonDiscovery["peers"] = (() => {
  const raw = process.env.WORKBENCH_SCENARIO_PEER_DAEMONS;
  if (!raw) return [];
  const parsed = conformToZodSchema(z.array(z.object({ daemonId: z.uuid(), hostname: z.string().min(1), origin: z.url() }).strict()),
    JSON.parse(raw) as unknown, []).data;
  return parsed.map(peer => ({
    peerId: `scenario:${peer.daemonId}`, hostname: peer.hostname, phase: "verified" as const, origin: peer.origin,
    identity: { protocol: 1 as const, daemonId: peer.daemonId, hostname: peer.hostname, state: "ready" as const, wakeEnabled: false },
    endpoints: { httpOrigin: peer.origin, secureOrigin: null },
  }));
})();

function abortableDelay(delayMs: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, delayMs);
    signal.addEventListener("abort", abort, { once: true });
  });
}
type Registration = Extract<WorkbenchServiceIntent, { method: "service/app/register" }>["registration"];
type PendingSettings = {
  token: string;
  settings: WorkbenchNetworkSettings;
  caller: SettingsCaller;
  loopbackOrigin: string | null;
  sourceOrigin: string;
  destinationOrigin: string;
  phase: NonNullable<WorkbenchNetworkSnapshot["change"]>["phase"];
  retainedPort: number;
  previewPort: number | null;
};

export default class WorkbenchNetworkController {
  private configurationValue: WorkbenchNetworkConfiguration | null = null;
  private get configuration() {
    if (!this.configurationValue) throw new Error("Network configuration is still loading.");
    return this.configurationValue;
  }
  private set configuration(value: WorkbenchNetworkConfiguration) { this.configurationValue = value; }
  private runtime: WorkbenchNetworkRuntime = {
    hostServe: { phase: "off", message: null, url: null },
    privateAccess: {
      phase: "off", message: null, url: null, hostname: null, loginUrl: null, nodeId: null, keyFingerprint: null, addresses: [],
      rootCertificate: null, rootFingerprint: null, certificateExpiresAt: null, pending: [],
    },
  };
  private executable: WorkbenchNetworkSnapshot["executable"] = { available: false, message: null };
  private operation: Promise<WorkbenchNetworkResult> | null = null;
  private phase: "active" | "suspended" | "closed" = "suspended";
  private failure: string | null = null;
  private ingressToken: string | null = null;
  private change: PendingSettings | null = null;
  private readonly listeners = new Set<() => void>();
  private client: ServiceClient | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly lifetime = new AbortController();
  private session: AbortController | null = null;
  private startup: Promise<void> | null = null;
  private registered: { generation: number; value: Registration } | null = null;
  private registrationWork: { generation: number; promise: Promise<void> } | null = null;
  private registrationFailure: { generation: number; message: string } | null = null;
  private serviceWasReady = false;
  private relaunching: Promise<void> | null = null;
  private readonly hostPlatform: string;

  constructor(private readonly options: {
    endpointPath: string;
    ensure(signal: AbortSignal): Promise<void>;
    /** Relaunch backoff wait; tests replace the timer. */
    sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
    /** `visOrigin` is the app's own vis listener, published beside the app so the relay serves it too. */
    readTarget: () => { appOrigin: string; visOrigin?: string | null } | null;
    wakeLocal: boolean;
    appPort?: Pick<WorkbenchAppPortControl, "read" | "current" | "update">;
    log: ProcessLogPort;
    privateIssue?: () => string | null;
    createClient?: () => ServiceClient;
  }) {
    this.hostPlatform = detectHostCertificatePlatform({ log: options.log });
  }

  start() {
    if (this.phase === "closed") throw new Error("Network settings have closed.");
    if (this.phase === "active") return;
    this.phase = "active";
    const session = new AbortController();
    this.session = session;
    this.ingressToken = randomBytes(32).toString("hex");
    const client = this.options.createClient?.() ?? new WorkbenchServiceClient({
      endpointPath: this.options.endpointPath, log: this.options.log,
    });
    this.client = client;
    this.unsubscribe = client.subscribe(() => this.acceptService(client, session));
    const startup = (async () => {
      try { await this.options.ensure(session.signal); }
      catch (error) {
        if (session.signal.aborted) return;
        this.report(error);
      }
      if (session.signal.aborted || this.client !== client) return;
      try { await client.start(); }
      catch (error) {
        if (session.signal.aborted) return;
        this.report(error);
      }
      if (!session.signal.aborted && this.client === client) this.acceptService(client, session);
    })();
    this.startup = startup;
    void startup.then(() => {
      if (this.startup === startup) this.startup = null;
    }, error => {
      if (this.startup === startup) this.startup = null;
      if (!session.signal.aborted && this.client === client) this.report(error);
    });
    this.publish();
  }

  getFacts() {
    const service = this.client?.getSnapshot();
    const current = service?.phase === "ready" && this.registered?.generation === service.generation;
    return {
      phase: current ? "current" as const : this.configurationValue ? "stale" as const
        : this.failure ? "failed" as const : "pending" as const,
      failure: this.registrationFailure && this.registrationFailure.generation === service?.generation
        ? this.registrationFailure?.message ?? null : this.failure ?? service?.failure ?? null,
      snapshot: this.configurationValue ? this.snapshot() : null,
    };
  }

  daemonSources() {
    const service = this.client?.getSnapshot();
    const discovery = this.discovery(null);
    return {
      current: service?.phase === "ready",
      attached: this.displayIdentity(service?.snapshot?.identity, this.runtime.host?.nodeId) ?? null,
      localOrigin: service?.phase === "ready" ? service.snapshot?.daemonOrigin ?? null : null,
      discovery: SCENARIO_PEERS.length ? { ...discovery, peers: [...discovery.peers, ...SCENARIO_PEERS] } : discovery,
    };
  }

  /** The host node of the network member labelled `label`, the name its daemons are shown by. */
  memberPeer(label: string) {
    return this.configurationValue?.members.find(member => member.label === label)?.hostNodeId ?? null;
  }

  private displayHostname(hostNodeId: string | null | undefined, fallback: string) {
    if (!hostNodeId) return fallback;
    return this.configurationValue?.members.find(member => member.hostNodeId === hostNodeId)?.label ?? fallback;
  }

  private displayIdentity(identity: WorkbenchDaemonIdentity | undefined, hostNodeId: string | null | undefined) {
    if (!identity) return undefined;
    const hostname = this.displayHostname(hostNodeId, identity.hostname);
    return hostname === identity.hostname ? identity : { ...identity, hostname };
  }

  private displayDiscovery(discovery: WorkbenchDaemonDiscovery): WorkbenchDaemonDiscovery {
    return {
      ...discovery,
      peers: discovery.peers.map(peer => {
        const hostname = this.displayHostname(peer.peerId, peer.hostname);
        if (peer.phase !== "verified") return hostname === peer.hostname ? peer : { ...peer, hostname };
        const identity = this.displayIdentity(peer.identity, peer.peerId)!;
        return hostname === peer.hostname && identity === peer.identity ? peer : { ...peer, hostname, identity };
      }),
    };
  }

  canAccessPeer(peerId: string): boolean | null {
    if (SCENARIO_PEERS.some(peer => peer.peerId === peerId)) return true;
    if (!this.configurationValue) return null;
    const group = this.configuration.group;
    if (!group || group.access === "all") return true;
    const viewer = this.runtime.host?.nodeId;
    if (!viewer) return null;
    const member = this.configuration.members.find(member => member.hostNodeId === peerId);
    return Boolean(member && (member.hostNodeId === viewer
      || group.grants.some(grant => grant.deviceNodeId === viewer && grant.appNodeId === member.nodeId)));
  }

  private acceptService(client: ServiceClient, session: AbortController) {
    if (session.signal.aborted || this.client !== client || this.phase !== "active") return;
    const state = client.getSnapshot();
    if (state.phase === "failed") this.relaunchHost(client, session, this.serviceWasReady);
    this.serviceWasReady = state.phase === "ready";
    const network = state.snapshot?.network;
    if (network) {
      this.configuration = network.configuration;
      this.runtime = network.runtime;
      this.executable = network.executable;
      this.failure = state.failure ?? network.failure;
    } else if (state.failure) this.failure = state.failure;
    if (state.phase === "ready" && network
      && this.registered?.generation !== state.generation
      && this.registrationFailure?.generation !== state.generation
      && this.registrationWork?.generation !== state.generation) {
      void this.synchronise().then(() => {
        if (session.signal.aborted || this.client !== client || state.generation !== client.getSnapshot().generation) return;
        if (this.options.wakeLocal && client.getSnapshot().snapshot?.identity.state === "sleeping") {
          void client.request({ method: "service/daemon/wake", retry: false }, session.signal).catch(error => {
            if (!session.signal.aborted && this.client === client) this.report(error);
          });
        }
      }, error => {
        if (!session.signal.aborted && this.client === client && state.generation === client.getSnapshot().generation) this.report(error);
      });
    }
    this.publish();
  }

  /**
   * The app owns its host's presence while it runs. A lost host is relaunched at once; a failed relaunch (or a failed
   * first launch) retries with backoff until the service is ready again. The session signal cancels the whole chain.
   */
  private relaunchHost(client: ServiceClient, session: AbortController, immediately: boolean) {
    if (this.relaunching) return;
    const sleep = this.options.sleep ?? abortableDelay;
    const relaunching = (async () => {
      for (let attempt = immediately ? 0 : 1; ; attempt++) {
        if (attempt > 0) await sleep(RELAUNCH_BACKOFF_MS[Math.min(attempt, RELAUNCH_BACKOFF_MS.length) - 1]!, session.signal);
        if (session.signal.aborted || this.client !== client) return;
        try {
          await this.options.ensure(session.signal);
          await client.reconnect();
          return;
        } catch (error) {
          if (session.signal.aborted || this.client !== client) return;
          this.report(error);
        }
      }
    })().catch((error: unknown) => {
      // Only cancellation ends the chain early; the session's owner is already retiring it.
      if (!session.signal.aborted && this.client === client) this.report(error);
    }).finally(() => {
      if (this.relaunching === relaunching) this.relaunching = null;
      // A loss reported while this chain was finishing found it still running; it is a fresh loss of a ready host.
      if (!session.signal.aborted && this.client === client && this.phase === "active" && client.getSnapshot().phase === "failed") {
        this.relaunchHost(client, session, true);
      }
    });
    this.relaunching = relaunching;
  }

  snapshot(): WorkbenchNetworkSnapshot {
    const target = this.options.readTarget();
    const service = this.client?.getSnapshot().snapshot;
    return structuredClone({
      configuration: this.configuration, runtime: this.runtime, executable: this.executable,
      hostPlatform: this.hostPlatform, busy: this.operation !== null, failure: this.failure,
      localUrl: target ? new URL("/launch", target.appOrigin).href : null,
      ...(this.options.appPort?.current?.() ? { localPort: this.options.appPort.current() ?? undefined } : {}),
      change: this.change ? {
        phase: this.change.phase, sourceOrigin: this.change.sourceOrigin, destinationOrigin: this.change.destinationOrigin,
      } : null,
      daemon: this.displayIdentity(service?.identity, this.runtime.host?.nodeId),
      daemonFailure: service?.failure ?? null,
    });
  }

  /**
   * The address browsers should open for this installation's chosen connection mode, with that mode (null when its
   * configuration never loaded); null while the mode is still starting. Modes waiting on the user, off or failed fall
   * back to the loopback app, which always works on this machine.
   */
  launch(): WorkbenchNetworkLaunch | null {
    const target = this.options.readTarget();
    const local = target ? new URL("/launch", target.appOrigin).href : null;
    if (!this.configurationValue) return this.failure && local ? { url: local, mode: null } : null;
    const mode = workbenchNetworkMode(this.configuration);
    if (mode === "localhost") return local ? { url: local, mode } : null;
    const status = mode === "tailnet-service" ? this.runtime.privateAccess : this.runtime.hostServe;
    if (status.phase === "starting") return null;
    const url = status.phase === "ready" && status.url ? new URL("/launch", status.url).href : local;
    return url ? { url, mode } : null;
  }

  discovery(deviceNodeId: string | null) {
    const discovery = this.displayDiscovery(
      this.client?.getSnapshot().snapshot?.discovery ?? { refreshing: false, peers: [] },
    );
    if (!this.configurationValue) return { refreshing: true, peers: [] };
    const group = this.configuration.group;
    if (!group || group.access === "all") return discovery;
    const viewer = deviceNodeId ?? this.runtime.host?.nodeId;
    if (!viewer) return { refreshing: discovery.refreshing, error: discovery.error, peers: [] };
    return {
      refreshing: discovery.refreshing,
      error: discovery.error,
      peers: discovery.peers.filter(peer => {
        const member = this.configuration.members.find(member => member.hostNodeId === peer.peerId);
        return member && (member.hostNodeId === viewer
          || group.grants.some(grant => grant.deviceNodeId === viewer && grant.appNodeId === member.nodeId));
      }),
    };
  }

  hostReloadDirt() { return this.client?.getSnapshot().snapshot?.reloadDirt ?? null; }

  async reloadHost(scopes: readonly string[], signal?: AbortSignal) {
    const selected = scopes.map(scope => {
      if (scope !== "host:database" && scope !== "host:network" && scope !== "host:http" && scope !== "host:process") {
        throw new Error("Unknown host reload scope.");
      }
      return scope;
    });
    const client = this.client;
    const initial = client?.getSnapshot();
    if (!client || !initial || initial.phase !== "ready") throw new Error("The Workbench host is unavailable for reload.");
    const session = this.session;
    if (!session) throw new Error("The Workbench host session is unavailable.");
    const cancellation = signal ? AbortSignal.any([session.signal, signal]) : session.signal;
    cancellation.throwIfAborted();
    let pending = false;
    let acknowledged = false;
    let changed = () => {};
    const stop = client.subscribe(() => changed());
    let cancel = () => {};
    const completed = new Promise<void>((resolve, reject) => {
      changed = () => {
        const current = client.getSnapshot();
        const dirt = current.snapshot?.reloadDirt;
        pending ||= Boolean(dirt?.pendingScopes.length);
        if (!acknowledged) return;
        if (cancellation.aborted) { reject(cancellation.reason); return; }
        if (dirt?.error && (pending || dirt.error !== initial.snapshot?.reloadDirt?.error
          || current.generation !== initial.generation)) { reject(new Error(dirt.error)); return; }
        if (current.phase === "failed" && !selected.includes("host:process")) {
          reject(new Error(current.failure ?? "The Workbench host disconnected during reload."));
          return;
        }
        if (current.phase !== "ready") return;
        if (!dirt) { reject(new Error("Host reload completion is unavailable.")); return; }
        if (dirt.pendingScopes.length) return;
        const applied = !dirt.dirtyScopes.some(({ scope }) => selected.some(selectedScope => selectedScope === scope));
        if (selected.includes("host:process")) {
          if (current.generation !== initial.generation) resolve();
        } else if (pending || applied || current.generation !== initial.generation) resolve();
      };
      cancel = () => reject(cancellation.reason);
      cancellation.addEventListener("abort", cancel, { once: true });
    });
    // Attach rejection ownership before admission: a session may retire while
    // its acknowledgement is still in flight.
    const outcome = completed.then(() => ({ error: null }), error => ({ error }));
    try {
      const response = await client.request({ method: "service/reload", scopes: selected }, cancellation);
      if (response.kind === "error") throw new Error(response.message);
      if (response.kind !== "ok") throw new Error("The Workbench host did not acknowledge reload.");
      acknowledged = true;
      changed();
      const result = await outcome;
      if (result.error) throw result.error;
    } finally {
      stop();
      cancellation.removeEventListener("abort", cancel);
    }
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  ingress(headers: IncomingHttpHeaders): { deviceNodeId: string | null; manageApp: boolean; manageNetwork: boolean; trustHost: boolean } | null {
    const token = headers["x-workbench-network-token"];
    const device = headers["x-workbench-network-device"];
    const forwarded = Object.keys(headers).some(key => key.startsWith("x-workbench-network-")
      && key !== "x-workbench-network-request");
    if (forwarded) {
      if (!this.ingressToken || typeof token !== "string" || typeof device !== "string"
        || !device || device.length > 256 || !/^[a-f0-9]{64}$/u.test(token)
        || !timingSafeEqual(Buffer.from(token), Buffer.from(this.ingressToken))) return null;
    }
    if (!this.configurationValue) {
      return forwarded ? null : { deviceNodeId: null, manageApp: true, manageNetwork: false, trustHost: false };
    }
    const group = this.configuration.group;
    const owner = group && this.configuration.members.find(member => member.nodeId === group.ownerNodeId);
    const localOwner = !group || (this.runtime.privateAccess.nodeId
      ? group.ownerNodeId === this.runtime.privateAccess.nodeId
      : this.configuration.privateAccess?.role === "authority");
    const ownerDevice = forwarded && owner?.hostNodeId === device;
    return {
      deviceNodeId: forwarded ? device as string : null,
      manageApp: true,
      manageNetwork: Boolean(localOwner && (!forwarded || ownerDevice)),
      trustHost: !forwarded || Boolean(this.runtime.host?.nodeId && this.runtime.host.nodeId === device),
    };
  }

  stableOrigin(origin: string): string | null {
    if (!this.configurationValue) return null;
    let parsed: URL;
    try { parsed = new URL(origin); } catch { return null; }
    if (parsed.origin !== origin) return null;
    const privateAccess = this.configuration.privateAccess;
    if (privateAccess?.enabled && parsed.protocol === "https:" && parsed.port === ""
      && parsed.hostname === `${privateAccess.label}.wb.inthedark.boo`) return origin;
    if (this.configuration.hostServe.enabled && this.runtime.hostServe.phase === "ready"
      && parsed.origin === this.runtime.hostServe.url) return origin;
    return null;
  }

  canChangePort() { return this.change === null && this.operation === null; }

  async updateLocalPort(port: number) {
    const appPort = this.options.appPort;
    if (!appPort) throw new Error("The local listener owner is unavailable.");
    const caller = { deviceNodeId: null, origin: appPort.read().appOrigin };
    const prepared = await this.action({ action: "settings-prepare", settings: {
      mode: workbenchNetworkMode(this.configuration), localPort: port, tailnetPort: this.configuration.hostServe.port,
    } }, caller);
    if (prepared.kind !== "handoff") throw new Error("The local port change could not be prepared.");
    const finished = await this.action({ action: "settings-finish", token: prepared.token }, caller);
    if (finished.kind === "settings-pending") throw new Error(finished.message);
    return appPort.read();
  }

  action(input: WorkbenchNetworkAction, caller?: SettingsCaller): Promise<WorkbenchNetworkResult> {
    if (this.phase !== "active") return Promise.reject(new Error("Network settings are closing or reloading."));
    if (!this.configurationValue || this.client?.getSnapshot().phase !== "ready") {
      return Promise.reject(new Error("Network settings are still connecting."));
    }
    const action = WorkbenchNetworkActionSchema.parse(input);
    if (action.action === "cancel") {
      return (async () => {
        await this.send({ method: "service/network/action", action: { action: "cancel" } });
        return { kind: "ok" };
      })();
    }
    if (this.operation) return Promise.reject(new Error("Finish or cancel the current network action first."));
    if (this.change && action.action !== "settings-finish" && action.action !== "settings-cancel" && action.action !== "settings-resume") {
      return Promise.reject(new Error("Finish or cancel the pending settings change first."));
    }
    this.failure = null;
    const operation = (action.action.startsWith("settings-")
      ? this.applySettings(action, caller)
      : action.action === "access" || action.action === "access-prepare" || action.action === "app-access"
        ? this.applyAccess(action, caller) : this.apply(action)).catch((error: unknown) => {
      this.report(error);
      throw error;
    }).finally(() => {
      if (this.operation === operation) this.operation = null;
      this.publish();
    });
    this.operation = operation;
    this.publish();
    return operation;
  }

  async targetChanged() {
    if (this.phase !== "active") return;
    if (this.client?.getSnapshot().phase !== "ready" || !this.configurationValue) return;
    // The local-port owner awaits this subscriber. Its initiating settings
    // operation reconciles forwarding after update() returns.
    if (this.change?.phase === "applying" || this.change?.phase === "finalising") return;
    // Changing the bound listener must not wait indefinitely behind enrolment
    // or remote pairing. Cancellation is explicit and reaches the pending caller.
    await this.send({ method: "service/network/action", action: { action: "cancel" } });
    if (this.operation) await Promise.allSettled([this.operation]);
    if (this.phase !== "active") return;
    try { await this.synchronise(); }
    catch (error) { this.report(error); }
  }

  async close() {
    this.phase = "closed";
    this.lifetime.abort(new Error("App network owner closed."));
    this.listeners.clear();
    await this.stopProcess();
  }

  async suspend() {
    if (this.phase === "closed") return;
    this.phase = "suspended";
    await this.stopProcess();
  }

  async stopHostForInstall() {
    if (this.phase === "closed") throw new Error("App networking has closed.");
    const client = this.client;
    this.phase = "suspended";
    this.session?.abort(new Error("App networking suspended for installation repair."));
    try {
      if (this.startup) await this.startup;
      if (this.relaunching) await this.relaunching;
      if (!client || client.getSnapshot().phase !== "ready") throw new Error("The Workbench host is unavailable for installation repair.");
      const process = await client.request({ method: "service/process/read" }, this.lifetime.signal);
      if (process.kind === "error") throw new Error(process.message);
      if (process.kind !== "process") throw new Error("The Workbench host returned no process identity.");
      const stopped = await client.request({ method: "service/stop", instanceId: process.instanceId }, this.lifetime.signal);
      if (stopped.kind === "error") throw new Error(stopped.message);
      if (stopped.kind !== "ok") throw new Error("The Workbench host did not acknowledge installation shutdown.");
    } catch (error) {
      this.report(error);
      throw error;
    } finally {
      await this.stopProcess();
      this.publish();
    }
  }

  private async stopProcess() {
    const child = this.client;
    this.session?.abort(new Error("App network session retired."));
    this.session = null;
    this.client = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.registered = null;
    this.registrationFailure = null;
    this.ingressToken = null;
    this.serviceWasReady = false;
    try { await child?.close(); }
    finally {
      if (this.operation) await Promise.allSettled([this.operation]);
      if (this.startup) await this.startup;
      if (this.relaunching) await this.relaunching;
      if (this.registrationWork) await Promise.allSettled([this.registrationWork.promise]);
      this.registrationWork = null;
      this.change = null;
    }
  }

  private publish() {
    if (this.phase !== "closed") for (const listener of this.listeners) {
      try { listener(); }
      catch (error) {
        this.options.log({ source: "APP", subject: "network observer", status: "failed", error });
      }
    }
  }

  private report(error: unknown) {
    const message = error instanceof Error ? error.message.slice(0, 512) : "Network action failed.";
    if (this.failure !== message) this.options.log({ source: "APP", subject: "network action", status: "failed", error });
    this.failure = message;
    this.publish();
  }

  private synchronise(): Promise<void> {
    const client = this.client;
    if (!client || client.getSnapshot().phase !== "ready" || this.phase !== "active") return Promise.resolve();
    const generation = client.getSnapshot().generation;
    if (this.registrationWork?.generation === generation) {
      return this.registrationWork.promise.then(() => this.synchronise());
    }
    const registration = () => {
      const target = this.options.readTarget();
      if (!target) return null;
      if (!this.ingressToken) throw new Error("App ingress session is unavailable.");
      return {
        appOrigin: target.appOrigin, visOrigin: target.visOrigin ?? null, previewOrigin: null, ingressToken: this.ingressToken,
        previewHostPort: this.change?.previewPort ?? null,
        privateAppAllowed: !this.options.privateIssue?.(),
        retainedHostPort: this.change?.phase !== "finalising" && this.change?.retainedPort ? this.change.retainedPort : null,
      };
    };
    const promise = Promise.resolve().then(async () => {
      for (;;) {
        if (this.client !== client || this.phase !== "active" || client.getSnapshot().generation !== generation) return;
        const intended = registration();
        if (!intended) return;
        if (this.registered?.generation === generation && areDeeplyEqual(this.registered.value, intended)) return;
        await this.send({ method: "service/app/register", registration: intended });
        if (this.client !== client || client.getSnapshot().generation !== generation) return;
        const current = registration();
        if (!current || intended.appOrigin !== current.appOrigin
          || intended.visOrigin !== current.visOrigin
          || intended.previewHostPort !== current.previewHostPort
          || intended.retainedHostPort !== current.retainedHostPort
          || intended.privateAppAllowed !== current.privateAppAllowed
          || intended.ingressToken !== current.ingressToken) continue;
        this.registered = { generation, value: intended };
        this.registrationFailure = null;
        this.publish();
        return;
      }
    }).catch(error => {
      if (this.client === client && client.getSnapshot().generation === generation && client.getSnapshot().phase === "ready") {
        this.registrationFailure = { generation, message: error instanceof Error ? error.message.slice(0, 512) : "App registration failed." };
      }
      throw error;
    }).finally(() => {
      if (this.registrationWork?.promise === promise) this.registrationWork = null;
    });
    this.registrationWork = { generation, promise };
    return promise;
  }

  private async send(intent: WorkbenchServiceIntent): Promise<WorkbenchNetworkResult> {
    if (!this.client) throw new Error("The service connection is unavailable.");
    const response = await this.client.request(intent, this.session?.signal ?? this.lifetime.signal);
    return response.kind === "network-result" ? response.result : { kind: "ok" };
  }

  private isHost(caller: SettingsCaller) {
    return caller.deviceNodeId === null || caller.deviceNodeId === this.runtime.host?.nodeId;
  }

  private pendingCaller(change: PendingSettings, caller: SettingsCaller) {
    return change.caller.deviceNodeId === caller.deviceNodeId
      || caller.deviceNodeId === null && change.loopbackOrigin !== null && caller.origin === change.destinationOrigin;
  }

  private async applyAccess(
    action: Extract<WorkbenchNetworkAction, { action: "access" | "access-prepare" | "app-access" }>, caller?: SettingsCaller,
  ): Promise<WorkbenchNetworkResult> {
    if (action.action === "access-prepare" && !caller) throw new Error("Access changes require an authenticated browser connection.");
    const policy = action.action === "app-access" ? action : { ...action, action: "access" as const };
    const keepsCaller = (device: string) => policy.action === "app-access"
      ? this.configuration.group?.access !== "selected" || policy.deviceNodeIds.includes(device)
      : policy.access !== "selected"
        || policy.grants.some(grant => grant.deviceNodeId === device && grant.appNodeId === this.runtime.privateAccess.nodeId);
    if (caller?.deviceNodeId && !this.isHost(caller) && !keepsCaller(caller.deviceNodeId)) {
      throw new Error("Use this app's local host to remove access for your current device.");
    }
    return await this.apply(policy);
  }

  private async applySettings(action: WorkbenchNetworkAction, caller?: SettingsCaller): Promise<WorkbenchNetworkResult> {
    if (!caller) throw new Error("Settings changes require an authenticated browser connection.");
    if (action.action === "settings-resume") {
      const change = this.change;
      if (!change) throw new Error("This settings change is no longer pending.");
      if (!this.pendingCaller(change, caller)) throw new Error("Continue from the device that started this change.");
      return { kind: "handoff", token: change.token,
        origin: change.phase === "returning" ? change.sourceOrigin : change.destinationOrigin, returning: change.phase === "returning" };
    }
    if (action.action === "settings-prepare") {
      const settings = action.settings;
      const local = this.options.appPort;
      if (!local) throw new Error("Connection settings are unavailable until the app reloads.");
      if (!this.isHost(caller) && settings.mode === "localhost") throw new Error("Use this app's local host to disable remote access.");
      assertAppTailnetPort(settings.tailnetPort);
      if (!local.read().editable && settings.localPort !== local.read().currentPort) throw new Error("The local port is controlled by the environment.");
      if (settings.mode === "tailnet-service") {
        const issue = this.options.privateIssue?.();
        if (issue) throw new Error(issue);
        if (!settings.label && !this.configuration.privateAccess) throw new Error("Choose a machine name first.");
      }
      const transfer = this.configuration.group?.transfer;
      if (this.configuration.rename || transfer && transfer.phase !== "activated") throw new Error("Finish the pending identity change first.");
      const source = new URL(caller.origin);
      const localOrigin = local.read().appOrigin;
      const localAddress = source.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(source.hostname)
        && source.port === new URL(localOrigin).port && source.origin === caller.origin;
      if (caller.deviceNodeId ? !this.stableOrigin(caller.origin) : !localAddress) {
        throw new Error("Use the app's current address to change connection settings.");
      }
      const loopback = caller.deviceNodeId !== null && settings.mode === "localhost";
      const redirect = !loopback && caller.deviceNodeId !== null && (
        source.protocol === "https:" && (settings.mode !== "tailnet-service"
          || settings.removeRegistration || settings.label && settings.label !== this.configuration.privateAccess?.label)
        || source.protocol === "http:" && Number(source.port) !== settings.tailnetPort
      );
      const change: PendingSettings = {
        token: randomUUID(), settings, caller,
        loopbackOrigin: loopback ? localOrigin : null,
        sourceOrigin: caller.origin, destinationOrigin: loopback ? localOrigin : caller.origin,
        phase: "preparing", retainedPort: this.configuration.hostServe.enabled ? this.configuration.hostServe.port : 0,
        previewPort: redirect || settings.mode !== "localhost" && (
          !this.configuration.hostServe.enabled || settings.tailnetPort !== this.configuration.hostServe.port
        ) ? settings.tailnetPort : null,
      };
      this.change = change;
      try {
        if (change.previewPort) {
          await this.synchronise();
          if (this.runtime.hostServe.phase !== "ready" || !this.runtime.hostServe.url) {
            throw new Error(this.runtime.hostServe.message ?? "The replacement tailnet address is not ready.");
          }
          if (redirect) change.destinationOrigin = new URL(this.runtime.hostServe.url).origin;
        }
        change.phase = "prepared";
        return { kind: "handoff", token: change.token, origin: change.destinationOrigin, returning: false };
      } catch (error) {
        this.change = null;
        try { await this.synchronise(); } catch (restoreError) { this.report(restoreError); }
        throw error;
      }
    }
    if (action.action !== "settings-finish" && action.action !== "settings-cancel") throw new Error("Invalid settings action.");
    const change = this.change;
    if (!change || change.token !== action.token) throw new Error("This settings change is no longer pending.");
    if (!this.pendingCaller(change, caller)) throw new Error("Continue from the device that started this change.");
    if (action.action === "settings-cancel") {
      if (change.phase === "failed") throw new Error("Some settings may already be applied. Retry Apply from the surviving address.");
      if (caller.origin !== change.sourceOrigin) {
        change.phase = "returning";
        return { kind: "handoff", token: change.token, origin: change.sourceOrigin, returning: true };
      }
      this.change = null;
      await this.synchronise();
      return { kind: "settings-saved", origin: change.sourceOrigin };
    }
    if (caller.origin !== change.destinationOrigin) throw new Error("Open the destination address before finishing this change.");
    const settings = change.settings;
    change.phase = "applying";
    try {
      if (settings.localPort !== this.options.appPort!.read().currentPort) await this.options.appPort!.update(settings.localPort);
      // Repoint forwarding immediately after the existing bind-first owner moves.
      await this.synchronise();
      if (settings.label && settings.label !== this.configuration.privateAccess?.label) {
        await this.apply({ action: "machine-name", label: settings.label });
      }
      if (settings.removeRegistration) await this.apply({ action: "remove-registration" });
      await this.send({ method: "service/network/settings", mode: settings.mode, port: settings.tailnetPort });
      change.phase = "finalising";
      change.previewPort = null;
      await this.synchronise();
      if (settings.mode !== "localhost" && this.runtime.hostServe.phase === "failed") {
        throw new Error(this.runtime.hostServe.message ?? "Tailnet forwarding could not be applied.");
      }
      const origin = this.settingsOrigin(change);
      this.change = null;
      return { kind: "settings-saved", origin };
    } catch (error) {
      change.phase = "failed";
      change.destinationOrigin = this.settingsOrigin(change);
      try { await this.synchronise(); } catch (forwardError) { this.report(forwardError); }
      this.report(error);
      return { kind: "settings-pending", token: change.token, origin: change.destinationOrigin,
        message: this.failure ?? "Some settings could not be applied." };
    }
  }

  private settingsOrigin(change: PendingSettings) {
    if (change.caller.deviceNodeId && !change.loopbackOrigin) return change.destinationOrigin;
    const origin = new URL(change.loopbackOrigin ?? change.sourceOrigin);
    origin.port = String(this.options.appPort!.read().currentPort);
    return origin.origin;
  }

  private async apply(action: WorkbenchNetworkAction): Promise<WorkbenchNetworkResult> {
    if (action.action === "daemon-discovery-refresh") return this.send({ method: "service/discovery/refresh" });
    if (action.action === "daemon-wake-retry") return this.send({ method: "service/daemon/wake", retry: true });
    const privateChange = action.action === "prepare" || action.action === "mode" && action.mode === "tailnet-service"
      || action.action === "private-access" && action.enabled;
    const issue = privateChange ? this.options.privateIssue?.() : null;
    if (issue) throw new Error(issue);
    return this.send({ method: "service/network/action", action });
  }
}
