/*
 * Exports:
 * - claudeEffort: the selection's effort when Claude accepts it, else null for Claude's own default.
 * - claudeEnvironment: default eager tool-input streaming, disable account connectors and CLI context attachments, apply an optional config view, launch window and launch effort, and isolate fake-model traffic.
 */
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { z } from "workbench-shared/schema";

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly EffortLevel[];
const ClaudeEffortSchema = z.enum(CLAUDE_EFFORTS);

export function claudeEffort(value: string | null | undefined): EffortLevel | null {
  const parsed = ClaudeEffortSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function claudeEnvironment(
  endpoint?: string, view?: NodeJS.ProcessEnv, contextWindowTokens: number | null = null, effort: EffortLevel | null = null,
): NodeJS.ProcessEnv {
  // Claude Code enforces this window cap; only Workbench's launch window may set it, so an inherited one never caps below Workbench's edge.
  const { CLAUDE_CODE_AUTO_COMPACT_WINDOW: _inherited, ...merged } = { ...process.env, ...view };
  // An env effort outranks the launch's; only a selected effort displaces it.
  const { CLAUDE_CODE_EFFORT_LEVEL: _inheritedEffort, ...withoutEffort } = merged;
  const inherited = effort ? withoutEffort : merged;
  const env: NodeJS.ProcessEnv = {
    // Streams commentary-tool text as it is generated; an explicit user setting still wins.
    CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
    // Workbench spills oversized wb output itself, so this limit is only a crash guard.
    MAX_MCP_OUTPUT_TOKENS: "50000",
    ...inherited,
    ...(contextWindowTokens !== null ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextWindowTokens) } : {}),
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
    // Workbench owns injected context; queued steers still arrive as the CLI's remaining queued-command attachments.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    // Workbench owns tool exposure; claude.ai account connectors would otherwise auto-load.
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  };
  if (!endpoint) return env;
  for (const key of [
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
    "ANTHROPIC_VERTEX_PROJECT_ID", "AWS_PROFILE", "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS",
  ]) delete env[key];
  return {
    ...env,
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_AUTH_TOKEN: "workbench-fake",
    ANTHROPIC_API_KEY: "workbench-fake",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost",
  };
}
