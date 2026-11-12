/*
 * Exports:
 * - EMPTY_OBJECT_JSON_SCHEMA: McpServer's schema for tools without an object input.
 * - toolJsonSchema: one zod input or output schema as the JSON schema MCP lists.
 * - listedJsonSchema: the same, cached per owner and input shape, since every listing converts every tool.
 * - workbenchCommandToolSpec: one Workbench command as the MCP tool it is listed as.
 * - DEFAULT_WORKBENCH_MCP_INPUT_SHAPE: the input shape for specs shown outside one provider's listing.
 * - describeWorkbenchTools: full specs of chosen Workbench tools, for reveals.
 */
import { normalizeObjectSchema, type AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { WORKBENCH_CODE_MODE_TOOL_META as CODE_MODE_META } from "workbench-shared/workbench/commands/workbench-tool-audience";
import {
  getWorkbenchAgentCommandToolName, type WorkbenchAgentCommandDefinition,
} from "../lib/workbench/commands/workbench-agent-command-definition";
import { listWorkbenchAgentCommands } from "../lib/workbench/commands/workbench-agent-command-registry";
import { formatWorkbenchToolDetails } from "../mcp-servers/mcp-tool-search";
import { getWorkbenchMcpCommandInputSchema, type WorkbenchMcpInputShape } from "./workbench-mcp-tool-inputs";

export const EMPTY_OBJECT_JSON_SCHEMA = { type: "object" as const, properties: {} };

export function toolJsonSchema(schema: AnySchema, pipeStrategy: "input" | "output") {
  const object = normalizeObjectSchema(schema);
  return object ? toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy }) : EMPTY_OBJECT_JSON_SCHEMA;
}

/**
 * Input builders return fresh zod objects per call, so conversions are kept per owner (a command definition or a fixed tool) and
 * input shape. Listed schemas are only serialized, never mutated.
 */
const listedJsonSchemas = new WeakMap<object, Map<string, ReturnType<typeof toolJsonSchema>>>();
export function listedJsonSchema(owner: object, shape: WorkbenchMcpInputShape, pipeStrategy: "input" | "output", build: () => AnySchema) {
  const key = `${pipeStrategy}:${shape.parallelShells}:${shape.waitTimeouts}:${shape.shellYields}`;
  let byShape = listedJsonSchemas.get(owner);
  if (!byShape) listedJsonSchemas.set(owner, byShape = new Map());
  let schema = byShape.get(key);
  if (!schema) byShape.set(key, schema = toolJsonSchema(build(), pipeStrategy));
  return schema;
}

/** Wait timeouts only change long waits; shell fields only the shell, which is never revealed. */
export const DEFAULT_WORKBENCH_MCP_INPUT_SHAPE: WorkbenchMcpInputShape = { parallelShells: false, waitTimeouts: true, shellYields: false };

export function workbenchCommandToolSpec(name: string, definition: WorkbenchAgentCommandDefinition, shape: WorkbenchMcpInputShape): Tool & { description: string } {
  return {
    name,
    description: `${definition.description}\n\nCLI equivalent: ${definition.usage}`,
    inputSchema: listedJsonSchema(definition, shape, "input",
      () => getWorkbenchMcpCommandInputSchema(definition, shape)) as Tool["inputSchema"],
    annotations: {
      destructiveHint: definition.effects.destructive ?? false,
      idempotentHint: definition.effects.idempotent ?? false,
      openWorldHint: definition.effects.openWorld ?? false,
      readOnlyHint: definition.effects.readOnly ?? false,
    },
    ...(definition.mcpCodeModeEligible ? { _meta: CODE_MODE_META } : {}),
  };
}

/** Full `mcp_tools` details of these Workbench tools, in the order asked; ids no command answers to are skipped. */
export function describeWorkbenchTools(toolIds: readonly string[]) {
  const commands = new Map(listWorkbenchAgentCommands().map(definition => [getWorkbenchAgentCommandToolName(definition), definition]));
  return formatWorkbenchToolDetails(toolIds.flatMap(id => {
    const definition = commands.get(id);
    return definition ? [workbenchCommandToolSpec(id, definition, DEFAULT_WORKBENCH_MCP_INPUT_SHAPE)] : [];
  }));
}
