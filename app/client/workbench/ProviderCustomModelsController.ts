/*
 * Exports:
 * - ProviderCatalogueModel: one model the provider harness offers now, as `subprovider/model`.
 * - ProviderCustomModelsState: one provider harness's merged model config, its live model catalogue, busy flag and last error.
 * - ProviderCustomModelsPort: the daemon calls the model config editor needs.
 * - default ProviderCustomModelsController: own one provider harness's custom model reads and edits on one daemon, with the
 *   catalogue they change; newer operations fence older replies out.
 */
import type {
  ProviderCustomModelEdit, ProviderCustomModelsSnapshot, ProviderCustomModelsUpdate,
} from "workbench-shared/workbench/provider/provider-custom-models";

export interface ProviderCatalogueModel { id: string; displayName: string; hidden: boolean }

export interface ProviderCustomModelsState {
  /** Undefined until the first read; null when the provider has no configurable models. */
  snapshot: ProviderCustomModelsSnapshot | null | undefined;
  catalogue: readonly ProviderCatalogueModel[];
  busy: boolean;
  error: string;
}

export interface ProviderCustomModelsPort {
  read(provider: string): Promise<ProviderCustomModelsSnapshot | null>;
  update(params: ProviderCustomModelsUpdate): Promise<ProviderCustomModelsSnapshot>;
  /** The harness's live model catalogue; `forceRefresh` skips the daemon's cache after an edit. */
  catalogue(provider: string, forceRefresh: boolean): Promise<readonly ProviderCatalogueModel[]>;
}

export default class ProviderCustomModelsController {
  private state: ProviderCustomModelsState = { snapshot: undefined, catalogue: [], busy: false, error: "" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private disposed = false;

  constructor(private readonly port: ProviderCustomModelsPort, private readonly provider: string) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  refresh() { return this.perform(() => this.port.read(this.provider), false, "Couldn't read model settings."); }

  /** Resolves true when the daemon saved every edit. */
  apply(edits: ProviderCustomModelEdit[]) {
    if (!edits.length) return Promise.resolve(true);
    return this.perform(() => this.port.update({ provider: this.provider, edits }), true, "Couldn't save model settings.");
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }

  private async perform(operation: () => Promise<ProviderCustomModelsSnapshot | null>, forceRefresh: boolean, fallback: string) {
    if (this.disposed) return false;
    const generation = ++this.generation;
    this.update({ busy: true, error: "" });
    try {
      const snapshot = await operation();
      const catalogue = snapshot ? await this.port.catalogue(this.provider, forceRefresh) : [];
      if (generation === this.generation) this.update({ snapshot, catalogue, busy: false });
      return true;
    } catch (error) {
      if (generation === this.generation) this.update({ busy: false, error: (error instanceof Error ? error.message : fallback).slice(0, 500) });
      return false;
    }
  }

  private update(patch: Partial<ProviderCustomModelsState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
