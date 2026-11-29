/*
 * Exports:
 * - WorkbenchUserAvailabilitySnapshot: whether this app's user marked themselves away.
 * - default WorkbenchUserAvailability: own the app-wide away fact over the shared app-state store; every browser and daemon
 *   presence reads it from here.
 */
import type WorkbenchBrowserStateRegistry from "./WorkbenchBrowserStateRegistry.ts";

export interface WorkbenchUserAvailabilitySnapshot {
  away: boolean;
}

type SharedState = Pick<WorkbenchBrowserStateRegistry, "readGlobalPreference" | "mutate" | "subscribeBrowser">;

export default class WorkbenchUserAvailability {
  constructor(private readonly state: SharedState) {}

  read(): WorkbenchUserAvailabilitySnapshot {
    return { away: this.state.readGlobalPreference("userAway") === true };
  }

  available() {
    return !this.read().away;
  }

  async setAway(away: boolean) {
    await this.state.mutate({ action: "put", record: { kind: "globalPreference", preference: { key: "userAway", value: away } } });
    return this.read();
  }

  /** Calls `listener` only when away flips; the shared store also changes for every unrelated app-wide write. */
  subscribe(listener: () => void) {
    let away = this.read().away;
    return this.state.subscribeBrowser(undefined, () => {
      const next = this.read().away;
      if (next === away) return;
      away = next;
      listener();
    });
  }
}
