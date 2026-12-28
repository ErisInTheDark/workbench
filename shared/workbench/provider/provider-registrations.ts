/*
 * Exports:
 * - default providerRegistrations: installed provider keys and graph registrations.
 * - WorkbenchProviderKey: installed provider key.
 * - WorkbenchProviderRegistration: installed definition registration.
 * - installedProviderKeys: providers included in this build, not all retained storage identities.
 * - defaultProviderKey: installed default for new provider selection.
 * - attendedOnlyProviderKeys: providers automated events may steer but never start a turn on.
 */
const providerRegistrations = {
  codex: "codexProvider",
  opencode: "openCodeProvider",
  claude: "claudeProvider",
  antigravity: "antigravityProvider",
} as const;
export default providerRegistrations;
export type WorkbenchProviderKey = keyof typeof providerRegistrations;
export const defaultProviderKey: WorkbenchProviderKey = "codex";
export type WorkbenchProviderRegistration = typeof providerRegistrations[WorkbenchProviderKey];
export const installedProviderKeys = Object.freeze(Object.keys(providerRegistrations) as WorkbenchProviderKey[]);
/** Providers whose terms leave unattended turns unsettled: automated events may steer a live turn, never start one. */
export const attendedOnlyProviderKeys: ReadonlySet<WorkbenchProviderKey> = new Set(["antigravity"]);
