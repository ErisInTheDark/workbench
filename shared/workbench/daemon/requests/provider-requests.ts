/*
 * Exports:
 * - providerDaemonRequests: daemon requests for provider models, user-configured models and providers, context capabilities, account
 *   limits, account sign-in, sandbox
 *   networking, Windows sandbox setup, provider runtime installs, installation updates and records, and the virtual repository runtime.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchListModelsOptions, WorkbenchModelContextCapability } from "../../../types.ts";
import { InstallationRecordStatusSchema, type InstallationRecordStatus } from "../../installation-record.ts";
import { InstallationPullResultSchema, type InstallationPullResult } from "../../installation-update.ts";
import type { InstallationPullOptions } from "../../installation-update-prediction.ts";
import { WorkbenchAccountLimitsSchema, type WorkbenchAccountLimits } from "../../provider/provider-account.ts";
import {
  ProviderAccountSnapshotSchema, type ProviderAccountRequest, type ProviderAccountSnapshot, type ProviderSignInAttemptRequest,
  type ProviderSignInCodeRequest, type ProviderSignInStartRequest, type ProviderSignOutRequest,
} from "../../provider/provider-account-sign-in.ts";
import {
  ProviderCustomModelsSnapshotSchema, type ProviderCustomModelsSnapshot, type ProviderCustomModelsUpdate,
} from "../../provider/provider-custom-models.ts";
import { WorkbenchModelOptionSchema, type WorkbenchModelOption } from "../../provider/provider-model.ts";
import {
  ProviderRuntimesSnapshotSchema, type ProviderRuntimeInstallRequest, type ProviderRuntimesSnapshot,
} from "../../provider/provider-runtime.ts";
import {
  WorkbenchSandboxNetworkSettingsResponseSchema,
  type WorkbenchSandboxNetworkSettingsResponse, type WorkbenchSandboxNetworkUpdate,
} from "../../provider/provider-settings.ts";
import { WindowsSandboxStatusSchema, type WindowsSandboxStatus } from "../../provider/windows-sandbox.ts";
import { VirtualRepoAvailabilitySchema, type VirtualRepoAvailability } from "../../repo/virtual-repo-contract.ts";
import { WorkbenchModelContextCapabilitySchema } from "../../thread/thread-profile.ts";
import { defineDaemonRequest } from "../define-daemon-request.ts";

const ok = z.object({ ok: z.literal(true) }).strict();

export const providerDaemonRequests = {
  "models/list": defineDaemonRequest<{ provider: string } & WorkbenchListModelsOptions, { data: WorkbenchModelOption[] }>()({
    route: "installation", result: z.object({ data: z.array(WorkbenchModelOptionSchema) }), parsed: true,
  }),
  "models/context/read": defineDaemonRequest<{ provider: string }, { data: WorkbenchModelContextCapability[] }>()({
    route: "installation", result: z.object({ data: z.array(WorkbenchModelContextCapabilitySchema) }).strict(),
  }),
  "account/limits/read": defineDaemonRequest<{ provider: string }, WorkbenchAccountLimits>()({ route: "installation", result: WorkbenchAccountLimitsSchema }),
  "sandbox-network/read": defineDaemonRequest<{ projectId?: string }, WorkbenchSandboxNetworkSettingsResponse>()({
    route: "installation", result: WorkbenchSandboxNetworkSettingsResponseSchema,
  }),
  "sandbox-network/update": defineDaemonRequest<WorkbenchSandboxNetworkUpdate, WorkbenchSandboxNetworkSettingsResponse>()({
    route: "installation", result: WorkbenchSandboxNetworkSettingsResponseSchema,
  }),
  "windows-sandbox/read": defineDaemonRequest<object, WindowsSandboxStatus>()({ route: "installation", result: WindowsSandboxStatusSchema }),
  "windows-sandbox/set-up": defineDaemonRequest<object, WindowsSandboxStatus>()({ route: "installation", result: WindowsSandboxStatusSchema }),
  "provider/account/read": defineDaemonRequest<ProviderAccountRequest, ProviderAccountSnapshot>()({
    route: "installation", result: ProviderAccountSnapshotSchema,
  }),
  "provider/account/sign-in/start": defineDaemonRequest<ProviderSignInStartRequest, ProviderAccountSnapshot>()({
    route: "installation", result: ProviderAccountSnapshotSchema,
  }),
  "provider/account/sign-in/code": defineDaemonRequest<ProviderSignInCodeRequest, ProviderAccountSnapshot>()({
    route: "installation", result: ProviderAccountSnapshotSchema,
  }),
  "provider/account/sign-in/wait": defineDaemonRequest<ProviderSignInAttemptRequest, ProviderAccountSnapshot>()({
    route: "installation", result: ProviderAccountSnapshotSchema,
  }),
  "provider/account/sign-in/cancel": defineDaemonRequest<ProviderSignInAttemptRequest, ProviderAccountSnapshot>()({
    route: "installation", result: ProviderAccountSnapshotSchema,
  }),
  "provider/account/sign-out": defineDaemonRequest<ProviderSignOutRequest, ProviderAccountSnapshot>()({
    route: "installation", result: ProviderAccountSnapshotSchema,
  }),
  /** `data` is null when the provider has no user-configurable models. */
  "provider/custom-models/read": defineDaemonRequest<ProviderAccountRequest, { data: ProviderCustomModelsSnapshot | null }>()({
    route: "installation", result: z.object({ data: ProviderCustomModelsSnapshotSchema.nullable() }).strict(),
  }),
  "provider/custom-models/update": defineDaemonRequest<ProviderCustomModelsUpdate, ProviderCustomModelsSnapshot>()({
    route: "installation", result: ProviderCustomModelsSnapshotSchema,
  }),
  "provider/runtime/read": defineDaemonRequest<object, ProviderRuntimesSnapshot>()({ route: "installation", result: ProviderRuntimesSnapshotSchema }),
  "provider/runtime/install": defineDaemonRequest<ProviderRuntimeInstallRequest, ProviderRuntimesSnapshot>()({
    route: "installation", result: ProviderRuntimesSnapshotSchema,
  }),
  "installation/update/pull": defineDaemonRequest<InstallationPullOptions, InstallationPullResult>()({ route: "installation", result: InstallationPullResultSchema }),
  "installation/update/failure/dismiss": defineDaemonRequest<object, { ok: true }>()({ route: "installation", result: ok }),
  "installation/record/read": defineDaemonRequest<object, InstallationRecordStatus>()({ route: "installation", result: InstallationRecordStatusSchema }),
  "installation/record/adopt": defineDaemonRequest<object, InstallationRecordStatus>()({ route: "installation", result: InstallationRecordStatusSchema }),
  "repo/runtime/read": defineDaemonRequest<object, VirtualRepoAvailability>()({ route: "installation", result: VirtualRepoAvailabilitySchema }),
};
