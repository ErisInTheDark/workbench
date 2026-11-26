/*
 * Exports:
 * - default WorkbenchProvider: provider-neutral daemon capabilities.
 * - WorkbenchProviderOperation: graph entry for one awaited provider operation.
 */
import type { WorkbenchListModelsOptions, WorkbenchModelContextCapability, WorkbenchModelOption } from "workbench-shared/types";
import type { WorkbenchProviderRegistration } from "workbench-shared/workbench/provider/provider-registrations";
import type { WorkbenchProviderThreads } from "workbench-shared/workbench/provider/provider-thread";
import type { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchProviderInteractions } from "workbench-shared/workbench/provider/provider-interaction";
import type { WorkbenchProviderTools } from "./provider-execution";
import type ProviderSignInSession from "./ProviderSignInSession";
import type { WorkbenchProviderBrowse } from "workbench-shared/workbench/provider/provider-browse";
import type { WorkbenchProviderSandboxNetwork } from "workbench-shared/workbench/provider/provider-settings";
import type { WorkbenchProviderSingleFile } from "workbench-shared/workbench/provider/provider-single-file";
import type { WorkbenchProviderContext } from "workbench-shared/workbench/provider/provider-context";
import type { ApprovalReviewerAvailability, ApprovalReviewVerdict } from "workbench-shared/workbench/approval-review/approval-review-settings";

export default interface WorkbenchProvider {
  readonly context?: WorkbenchProviderContext;
  readonly singleFile?: WorkbenchProviderSingleFile;
  /** Judge one approval request with a provider-hosted reviewer model, using the user's provider login. */
  readonly approvalReview?: {
    /** Whether the signed-in provider account can use the reviewer. */
    availability(): Promise<ApprovalReviewerAvailability>;
    review(state: string, signal: AbortSignal): Promise<ApprovalReviewVerdict>;
  };
  readonly threads: WorkbenchProviderThreads;
  readonly interactions?: WorkbenchProviderInteractions;
  readonly tools?: WorkbenchProviderTools;
  readonly browse?: WorkbenchProviderBrowse;
  /** Whether the provider's service answers connections right now, without spending a turn; null when it cannot tell. */
  readonly reachability?: { probe(): Promise<boolean | null> };
  readonly account?: {
    limits: { read(): Promise<WorkbenchAccountLimits> };
    /** Sign the provider's own accounts in and out, writing the stores its native clients use. */
    signIn?: Pick<ProviderSignInSession, "read" | "start" | "submitCode" | "wait" | "cancel" | "signOut">;
  };
  readonly configuration: {
    readonly sandboxNetwork?: WorkbenchProviderSandboxNetwork;
    readonly modelContext: {
      read(): Promise<WorkbenchModelContextCapability[]>;
    };
    readonly models: { read(options?: WorkbenchListModelsOptions): Promise<WorkbenchModelOption[]> };
    readonly guidance: { contains(sections: string[]): Promise<boolean[]> };
  };
}

export type WorkbenchProviderOperation = <T>(
  registration: WorkbenchProviderRegistration,
  operation: (provider: WorkbenchProvider) => Promise<T> | T,
  label: string,
) => Promise<T>;
