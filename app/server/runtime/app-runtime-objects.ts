/*
 * Exports:
 * - AppRuntimeObjects: live registrations populated by the app reload graph.
 */
import type WorkbenchFrontendCompiler from "../WorkbenchFrontendCompiler.ts";
import type WorkbenchNetworkController from "../network/WorkbenchNetworkController.ts";
import type WorkbenchAppStateRepository from "../state/WorkbenchAppStateRepository.ts";
import type WorkbenchPresentationRepository from "../state/WorkbenchPresentationRepository.ts";
import type WorkbenchPresentationController from "../state/WorkbenchPresentationController.ts";
import type WorkbenchBrowserStateRegistry from "../state/WorkbenchBrowserStateRegistry.ts";
import type WorkbenchUserAvailability from "../state/WorkbenchUserAvailability.ts";
import type WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import type WorkbenchAppHttpRouter from "./WorkbenchAppHttpRouter.ts";
import type WorkbenchAppReloadController from "./WorkbenchAppReloadController.ts";
import type WorkbenchAppReloadDirtController from "./WorkbenchAppReloadDirtController.ts";
import type WorkbenchAppReloadOrchestrator from "./WorkbenchAppReloadOrchestrator.ts";
import type WorkbenchAppUpdatePrediction from "./WorkbenchAppUpdatePrediction.ts";
import type WorkbenchDaemonSources from "../workspace/WorkbenchDaemonSources";
import type WebSocketTrafficBuffer from "workbench-shared/process/WebSocketTrafficBuffer";
import type WorkbenchWorkspaceController from "../workspace/WorkbenchWorkspaceController";
import type WorkbenchWorkspaceThreads from "../workspace/WorkbenchWorkspaceThreads";
import type WorkbenchWorkspaceDrafts from "../workspace/WorkbenchWorkspaceDrafts";
import type WorkbenchAttachmentTransfers from "../workspace/WorkbenchAttachmentTransfers";
import type WorkbenchGitPeerSync from "../workspace/WorkbenchGitPeerSync";
import type WorkbenchPresentationImportController from "../state/WorkbenchPresentationImportController";
import type WorkbenchThreadPlacementController from "../state/WorkbenchThreadPlacementController";

export interface AppRuntimeObjects {
  compiler: WorkbenchFrontendCompiler;
  database: WorkbenchAppStateRepository;
  presentationDatabase: WorkbenchPresentationRepository;
  presentation: WorkbenchPresentationController;
  http: WorkbenchAppHttpRouter;
  logger: WorkbenchProcessLogger;
  network: WorkbenchNetworkController;
  reloadController: WorkbenchAppReloadController;
  reloadDirt: WorkbenchAppReloadDirtController;
  reloadOrchestrator: WorkbenchAppReloadOrchestrator;
  updatePrediction: WorkbenchAppUpdatePrediction;
  state: WorkbenchBrowserStateRegistry;
  userAvailability: WorkbenchUserAvailability;
  topology: object;
  sources: WorkbenchDaemonSources;
  socketTraffic: WebSocketTrafficBuffer;
  workspace: WorkbenchWorkspaceController;
  workspaceThreads: WorkbenchWorkspaceThreads;
  threadPlacements: WorkbenchThreadPlacementController;
  workspaceDrafts: WorkbenchWorkspaceDrafts;
  attachmentTransfers: WorkbenchAttachmentTransfers;
  gitPeers: WorkbenchGitPeerSync;
  /** Daemons' agent relays, plus users' network approvals and grant edits. */
  agentRelay: import("../workspace/WorkbenchAgentRelay").default;
  presentationImport: WorkbenchPresentationImportController;
}
