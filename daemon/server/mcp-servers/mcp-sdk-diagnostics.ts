/*
 * Exports:
 * - McpSdkDiagnosticSink: receives one MCP SDK warning and the server whose operation raised it (null outside any).
 * - installMcpSdkDiagnostics: route the patched SDK's `[mcp-sdk]` warnings to a sink instead of the console; a later install replaces it.
 * - withMcpSdkDiagnosticSource: run one server's SDK operation so its warnings name that server.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type McpSdkDiagnosticSink = (server: string | null, message: string) => void;

/** The hook `patches/@modelcontextprotocol__client@*.patch` calls in place of `console.warn`, read on every warning. */
const HOOK = Symbol.for("workbench.mcpSdkDiagnostics");
const source = new AsyncLocalStorage<string>();

export function installMcpSdkDiagnostics(sink: McpSdkDiagnosticSink) {
  Object.defineProperty(globalThis, HOOK, {
    configurable: true,
    value: (message: string) => sink(source.getStore() ?? null, String(message)),
  });
}

export function withMcpSdkDiagnosticSource<T>(server: string, operation: () => Promise<T>) {
  return source.run(server, operation);
}
