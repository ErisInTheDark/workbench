/*
 * Exports:
 * - ProviderCatalogueModel: one model the provider harness offers now, as `subprovider/model`.
 * - ProviderCustomModelsState: one harness's merged model config, live catalogue and separate read/write errors.
 * - ProviderCustomModelsPort: the daemon calls the model config editor needs.
 * - default ProviderCustomModelsController: own one provider harness's custom model reads and edits on one daemon, with the
 *   catalogue they change; newer operations fence older replies out.
 */
import type {
  ProviderCustomModelEdit, ProviderCustomModelsSnapshot, ProviderCustomModelsUpdate,
} from "workbench-shared/workbench/provider/provider-custom-models";

export interface ProviderCatalogueModel {
  id: string;
  displayName: string;
  hidden: boolean;
  maxContextWindowTokens?: number | null;
}

export interface ProviderCustomModelsState {
  /** Undefined until the first read; null when the provider has no configurable models. */
  snapshot: ProviderCustomModelsSnapshot | null | undefined;
  catalogue: readonly ProviderCatalogueModel[];
  busy: boolean;
  error: string;
  catalogueError: string;
}

export interface ProviderCustomModelsPort {
  read(provider: string): Promise<ProviderCustomModelsSnapshot | null>;
  update(params: ProviderCustomModelsUpdate): Promise<ProviderCustomModelsSnapshot>;
  /** The harness's live model catalogue; `forceRefresh` skips the daemon's cache after an edit. */
  catalogue(provider: string, forceRefresh: boolean): Promise<readonly ProviderCatalogueModel[]>;
}

export default class ProviderCustomModelsController {
  private state: ProviderCustomModelsState = { snapshot: undefined, catalogue: [], busy: false, error: "", catalogueError: "" };
  private readonly listeners = new Set<() => void>();
  private configGeneration = 0;
  private catalogueGeneration = 0;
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

  /** Read the native catalogue without replacing the saved configuration or clearing its errors. */
  async refreshCatalogue(forceRefresh = false) {
    if (this.disposed || !this.state.snapshot) return;
    const generation = ++this.catalogueGeneration;
    try {
      const catalogue = await this.port.catalogue(this.provider, forceRefresh);
      if (generation === this.catalogueGeneration) this.update({ catalogue, catalogueError: "" });
    } catch (error) {
      if (generation === this.catalogueGeneration) this.update({
        catalogueError: (error instanceof Error ? error.message : "Couldn't read the model catalogue.").slice(0, 500),
      });
    }
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }

  private async perform(operation: () => Promise<ProviderCustomModelsSnapshot | null>, forceRefresh: boolean, fallback: string) {
    if (this.disposed) return false;
    const generation = ++this.configGeneration;
    this.update({ busy: true, error: "" });
    let snapshot: ProviderCustomModelsSnapshot | null;
    try {
      snapshot = await operation();
    } catch (error) {
      if (generation === this.configGeneration) this.update({ busy: false, error: (error instanceof Error ? error.message : fallback).slice(0, 500) });
      return false;
    }
    if (generation !== this.configGeneration || this.disposed) return true;
    if (!snapshot) {
      this.catalogueGeneration++;
      this.update({ snapshot, busy: false, catalogue: [], catalogueError: "" });
    } else {
      this.update({ snapshot, busy: false });
      await this.refreshCatalogue(forceRefresh);
    }
    return true;
  }

  private update(patch: Partial<ProviderCustomModelsState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
