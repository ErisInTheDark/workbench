/*
 * Exports:
 * - ApprovalReviewerIdSchema/ApprovalReviewerId: registered auto-approve reviewer identities.
 * - ApprovalReviewerCredential: where a reviewer's credential comes from.
 * - ApprovalReviewerDefinition: endpoint, model and credential source for one reviewer.
 * - APPROVAL_REVIEWERS: registry of auto-approve reviewers; add endpoints here.
 */
import { z } from "workbench-shared/schema";

export const ApprovalReviewerIdSchema = z.enum(["typesafe-jev", "opencode-go-jev", "codex-auto-review"]);
export type ApprovalReviewerId = z.infer<typeof ApprovalReviewerIdSchema>;

/**
 * `workbench-secret`: key stored encrypted by Workbench.
 * `opencode-go`: the OpenCode Go key in OpenCode's own credential store.
 * `codex-login`: the installed Codex provider's ChatGPT login.
 */
export type ApprovalReviewerCredential = "workbench-secret" | "opencode-go" | "codex-login";

export type ApprovalReviewerDefinition =
  | { label: string; transport: "systemone"; url: string; model: string; credential: "workbench-secret" | "opencode-go" }
  | { label: string; transport: "codex"; model: string; credential: "codex-login" };

export const APPROVAL_REVIEWERS = {
  "typesafe-jev": {
    label: "Jev via TypeSafe",
    transport: "systemone",
    url: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    credential: "workbench-secret",
  },
  "opencode-go-jev": {
    label: "Jev via OpenCode Go",
    transport: "systemone",
    url: "https://opencode.ai/inference/go/systemone/v1/systemone",
    model: "jev-1.16",
    credential: "opencode-go",
  },
  "codex-auto-review": {
    label: "Codex auto-review",
    transport: "codex",
    model: "codex-auto-review",
    credential: "codex-login",
  },
} as const satisfies Record<ApprovalReviewerId, ApprovalReviewerDefinition>;
