/*
 * Exports:
 * - default WorkbenchFileView: resolve document identity at the view boundary, independent of sidebar readiness, and
 *   show the folder index when the main pane's file tab asks for it, the markdown editor, the image view or the code view.
 */
import { useContext, useSyncExternalStore, type ComponentProps } from "react";
import { getWorkbenchFileKind } from "workbench-shared/workbench/project/tree-utils";
import WorkbenchCodeFileView from "../code/WorkbenchCodeFileView";
import WorkbenchImageFileView from "../image/WorkbenchImageFileView";
import WorkbenchClientContext from "../workbench-client-context";
import WorkbenchFilePanel from "./WorkbenchFilePanel";
import WorkbenchFolderIndex from "./WorkbenchFolderIndex";

const noSubscription = () => () => {};
const noRevision = () => 0;

export default function WorkbenchFileView({
  route, ...display
}: Omit<ComponentProps<typeof WorkbenchFilePanel>, "location">) {
  const navigator = useContext(WorkbenchClientContext)?.mounted?.projectNavigator;
  useSyncExternalStore(navigator?.subscribe ?? noSubscription, navigator?.getRevision ?? noRevision, noRevision);
  const target = navigator?.fileLocationFor(route) ?? null;
  if (route.fileIndex) return <WorkbenchFolderIndex location={target} route={route} />;
  // The same kinds open the same views as in a thread's dock; svg files have their own route.
  switch (getWorkbenchFileKind(route.filePath)) {
    case "image": return <WorkbenchImageFileView location={target} path={route.filePath} />;
    case "code": return <WorkbenchCodeFileView location={target} path={route.filePath} />;
    case "markdown":
    case "svg": return <WorkbenchFilePanel {...display} location={target} route={route} />;
  }
}
