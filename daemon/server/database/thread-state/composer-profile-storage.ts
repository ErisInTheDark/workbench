/*
 * Exports:
 * - profileRow: encode a complete composer selection as typed storage columns.
 * - decodeProfileRow: restore a saved selection without resolving its linked definition.
 */
import { WorkbenchComposerProfileSelectionSchema } from "workbench-shared/workbench/thread/composer-profile-selection";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";

export function profileRow(profile: WorkbenchComposerProfileTargetSelection) {
  return {
    selection_kind: profile.kind,
    profile_id: profile.kind === "profile" ? profile.profileId : null,
    agent_path: profile.settings.agentPath,
    agent_source: profile.settings.agentSource,
    harness_id: profile.settings.harness,
    model: profile.settings.model,
    reasoning_effort: profile.settings.reasoningEffort,
    service_tier: profile.settings.serviceTier,
    context_window_tokens: profile.settings.contextWindowTokens ?? null,
    approval_mode: profile.approvalMode ?? null,
  };
}

export function decodeProfileRow(row: Record<string, string | number | null>) {
  return WorkbenchComposerProfileSelectionSchema.parse({
    kind: row.selection_kind,
    ...(row.selection_kind === "profile" ? { profileId: row.profile_id } : {}),
    settings: {
      harness: row.harness_id, agentPath: row.agent_path, agentSource: row.agent_source,
      model: row.model, reasoningEffort: row.reasoning_effort, serviceTier: row.service_tier,
      ...(row.context_window_tokens !== null ? { contextWindowTokens: row.context_window_tokens } : {}),
    },
    ...(row.approval_mode != null ? { approvalMode: row.approval_mode } : {}),
  });
}
