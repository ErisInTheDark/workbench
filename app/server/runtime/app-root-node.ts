/*
 * Default export:
 * - app root graph: declare the process roots for reloadable app ownership: the app runtime and the event-loop watch.
 */
import { defineReloadableNodeGraph } from "workbench-shared/reload/ReloadableNode";

import type { AppProcessContext } from "./app-process-context.ts";
import type { AppRuntimeObjects } from "./app-runtime-objects.ts";
import AppLoopWatchNode from "./AppLoopWatchNode.ts";
import AppRuntimeNode from "./AppRuntimeNode.ts";

export default defineReloadableNodeGraph<AppProcessContext, AppRuntimeObjects, never>([AppRuntimeNode, AppLoopWatchNode]);
