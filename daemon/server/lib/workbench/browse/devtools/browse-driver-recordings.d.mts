/*
 * Exports: types for ./browse-driver-recordings.mjs, which drives DevTools recordings inside the Browse session process.
 * - WORKBENCH_RECORDING_COMMANDS/runDriverRecording/disposeDriverRecordings.
 */
export const WORKBENCH_RECORDING_COMMANDS: readonly string[];
export function runDriverRecording(manager: object, page: object, command: string, params?: object): Promise<object>;
export function disposeDriverRecordings(manager: object): void;
