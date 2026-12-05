/*
 * Exports:
 * - WORKBENCH_CODEX_MCP_SERVERS: the MCP server names Workbench installs into managed Codex threads; dependency-free so readers of Codex
 *   records can tell Workbench's tools apart without loading the command catalogue.
 */
export const WORKBENCH_CODEX_MCP_SERVERS = { codeMode: "wb", direct: "wbex" } as const;
