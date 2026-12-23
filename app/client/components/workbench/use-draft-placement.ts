/*
 * Exports:
 * - DraftPlacement: the shown draft's one in-flight move and how to start another.
 * - default useDraftPlacement: move the shown new task or saved draft to another project or folder: the client places it,
 *   then the url names it there; failures reach the shell error banner, and leaving the draft mid-move cancels quietly.
 */
"use client";

import { useState, type RefObject } from "react";

import type { ThreadPayload, WorkbenchComposerInputDraft } from "workbench-shared/types";
import { DraftIdSchema, type LogicalProjectId } from "workbench-shared/workbench/identity";
import {
  isSameDraftRouteIntent, withLogicalThreadDestination, type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { WorkbenchNavigateOptions } from "../../workbench/navigation/use-workbench-project-navigation";
import type DraftSessionController from "./thread-view/DraftSessionController";
import type { WorkbenchClientController } from "./workbench-client-context";

export interface DraftPlacement {
  isPending: boolean;
  /** Move the draft into `logicalProjectId`, at `location` or, when null, that project's preferred folder. */
  place(logicalProjectId: LogicalProjectId, location: ProjectLocationReference | null): void;
}

/** The shell owns both draft controls, above its own client and error providers, so it hands those in. */
export default function useDraftPlacement({ client, draftSession, navigate, reportError, route, routeRef, thread }: {
  client: WorkbenchClientController;
  draftSession: RefObject<DraftSessionController<WorkbenchComposerInputDraft> | null>;
  navigate: (route: WorkbenchRoute, options?: WorkbenchNavigateOptions) => void;
  reportError: (message: string) => void;
  /** The route the draft is open under. */
  route: WorkbenchRoute;
  /** The latest route; a move the user navigated away from places the draft but does not follow it. */
  routeRef: RefObject<WorkbenchRoute>;
  thread: ThreadPayload | null;
}): DraftPlacement {
  const [isPending, setIsPending] = useState(false);

  const move = async (logicalProjectId: LogicalProjectId, location: ProjectLocationReference | null) => {
    const target = route.threadTarget;
    const draftId = target?.kind === "draft" ? target.draftId : thread?.isDraft ? DraftIdSchema.parse(thread.id) : null;
    const controls = client.controls;
    const session = draftSession.current;
    if (!route.logical || !draftId || !controls || !session) throw new Error("The draft editor is unavailable.");
    await session.retarget(async () => {
      if (!isSameDraftRouteIntent(route, routeRef.current, draftId)) return false;
      const placed = await controls.placeDraft(draftId, logicalProjectId, location);
      if (!isSameDraftRouteIntent(route, routeRef.current, draftId)) return false;
      const destination = placed.saved
        ? withLogicalThreadDestination(route, logicalProjectId, null, { kind: "draft", draftId })
        // An unsaved new task keeps the home folder it was started in.
        : withLogicalThreadDestination(route, logicalProjectId, placed.location, target?.kind === "new" ? target : { kind: "new" });
      // The sidebar follows the draft to its new folder, as it does when the draft opens.
      navigate(client.mounted?.projectNavigator.withFolder(destination, placed.location) ?? destination, { replace: placed.saved });
      return true;
    });
  };

  return {
    isPending,
    place: (logicalProjectId, location) => {
      if (isPending) return;
      setIsPending(true);
      reportError("");
      void move(logicalProjectId, location)
        .catch(error => reportError((error instanceof Error ? error.message : "Unable to move this draft.").slice(0, 500)))
        .finally(() => setIsPending(false));
    },
  };
}
