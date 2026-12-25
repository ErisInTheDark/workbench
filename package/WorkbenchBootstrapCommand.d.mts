/*
 * Exports:
 * - WorkbenchChildExitError: a child exited with a non-zero status after reporting its own failure.
 * - default WorkbenchBootstrapCommand: bootstrap child commands and Windows executable lookup, including a bash that can run Workbench.
 */
import type { Writable } from "node:stream";

export class WorkbenchChildExitError extends Error {
  constructor(command: string, exitCode: number);
  readonly exitCode: number;
}

export interface WorkbenchBootstrapRunOptions {
  cwd?: string;
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
  environment?: Record<string, string | null | undefined>;
  output?: Writable;
  errorOutput?: Writable;
  interactive?: boolean;
}

export default class WorkbenchBootstrapCommand {
  constructor(options?: { output?: Writable; errorOutput?: Writable; environment?: NodeJS.ProcessEnv });
  environment: NodeJS.ProcessEnv;
  variable(name: string): string | undefined;
  environmentFor(overrides?: Record<string, string | null | undefined>): NodeJS.ProcessEnv;
  findExecutable(command: string): Promise<string | null>;
  /** The executable and any leading arguments that run `command`. */
  resolve(command: string): Promise<[string, ...string[]]>;
  resolveBash(): Promise<string>;
  run(command: string, args: readonly string[], options?: WorkbenchBootstrapRunOptions): Promise<void>;
}
