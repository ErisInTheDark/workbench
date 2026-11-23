/*
 * Exports:
 * - ProviderRuntimesState: one daemon's provider runtime snapshot, whether a read is running, installs this app follows, and the
 *   last read error.
 * - ProviderRuntimesPort: the daemon calls runtime installs need.
 * - default ProviderRuntimesController: one store per daemon client for its provider runtimes, so every settings row reading them
 *   sees the same installs: reads, daemon-owned installs this app starts or joins, and installs started elsewhere, followed until
 *   they settle.
 */
import type { ProviderRuntimeKey, ProviderRuntimesSnapshot } from "workbench-shared/workbench/provider/provider-runtime";

export interface ProviderRuntimesState {
  snapshot: ProviderRuntimesSnapshot | null;
  checking: boolean;
  installing: ReadonlySet<ProviderRuntimeKey>;
  error: string;
}

export interface ProviderRuntimesPort {
  read(): Promise<ProviderRuntimesSnapshot>;
  install(provider: ProviderRuntimeKey): Promise<ProviderRuntimesSnapshot>;
}

const controllers = new WeakMap<ProviderRuntimesPort, ProviderRuntimesController>();

export default class ProviderRuntimesController {
  static for(port: ProviderRuntimesPort) {
    let controller = controllers.get(port);
    if (!controller) {
      controller = new ProviderRuntimesController(port);
      controllers.set(port, controller);
    }
    return controller;
  }

  private state: ProviderRuntimesState = { snapshot: null, checking: false, installing: new Set(), error: "" };
  private readonly listeners = new Set<() => void>();
  /** Newer reads and settled installs fence older in-flight reads out. */
  private generation = 0;

  private constructor(private readonly port: ProviderRuntimesPort) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  check = () => {
    const current = ++this.generation;
    this.update({ checking: true, error: "" });
    void this.port.read().then(snapshot => {
      if (current === this.generation) this.accept(snapshot);
    }).catch((failure: unknown) => {
      if (current === this.generation) this.update({ error: (failure instanceof Error ? failure.message : "Runtime check failed.").slice(0, 500) });
    }).finally(() => {
      if (current === this.generation) this.update({ checking: false });
    });
  };

  /** Starts or joins the daemon-owned install; the daemon keeps going whatever this app does. */
  install = (provider: ProviderRuntimeKey) => {
    if (this.state.installing.has(provider)) return;
    this.update({ installing: new Set(this.state.installing).add(provider), error: "" });
    void this.port.install(provider).then(snapshot => {
      this.generation++;
      this.settle(provider);
      this.update({ checking: false });
      this.accept(snapshot);
    }).catch(() => {
      // A dropped socket doesn't stop the daemon's install; reread its real state instead of reporting failure.
      this.settle(provider);
      this.check();
    });
  };

  /** Installs started elsewhere (another tab, or the daemon updating a stale runtime) are joined from each fresh read. */
  private accept(snapshot: ProviderRuntimesSnapshot) {
    this.update({ snapshot });
    for (const status of snapshot.data) {
      if (status.state === "installing") this.install(status.provider);
    }
  }

  private settle(provider: ProviderRuntimeKey) {
    const installing = new Set(this.state.installing);
    installing.delete(provider);
    this.update({ installing });
  }

  private update(patch: Partial<ProviderRuntimesState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
