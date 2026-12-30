/*
 * Exports:
 * - default providerRegistrations: installed provider keys and graph registrations.
 * - WorkbenchProviderKey: installed provider key.
 * - WorkbenchProviderRegistration: installed definition registration.
 * - installedProviderKeys: providers included in this build, not all retained storage identities.
 * - defaultProviderKey: installed default for new provider selection.
 * - attendedOnlyProviderKeys: providers automated events may steer but never start a turn on, and Workbench starts one on only
 *   to deliver its user's held messages past a usage limit.
 * - selfPromptedProviderKeys: providers that keep their own agent prompt, so get no Workbench base prompt or agent definition.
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
/**
 * Providers whose terms leave unattended turns unsettled: automated events may steer a live turn, never start one, and Workbench
 * starts no hidden turn on them (unfinished-turn nudge, refresh resume, bare auto resume) except a usage-limit auto resume
 * carrying the user's held messages. Looked up by any harness, including retained ones no longer installed.
 */
export const attendedOnlyProviderKeys: ReadonlySet<string> = new Set<WorkbenchProviderKey>(["antigravity"]);
/**
 * Providers that run their vendor's own agent prompt and read project `AGENTS.md` files themselves: Workbench appends only its tool
 * mechanics, workflow, instruction packs and the project instructions their loader misses, never its base prompt or an agent definition.
 */
export const selfPromptedProviderKeys: ReadonlySet<string> = new Set<WorkbenchProviderKey>(["antigravity"]);
