/* Exports: default WorkbenchGitImageDiff: the focused file's before and after images on the shared image stage. */
"use client";
import WorkbenchImageStage, { type ImageStageImage } from "../image/WorkbenchImageStage";
import { useGitChangeset } from "./WorkbenchGitChangesetProvider";

export default function WorkbenchGitImageDiff() {
  const { snapshot } = useGitChangeset();
  const preview = snapshot.preview;
  if (!preview) return null;
  if (preview.unavailable) return <p className="py-4 text-sm text-fg/muted">{preview.unavailable}</p>;
  const images = (["before", "after"] as const).flatMap((side): ImageStageImage[] => {
    const data = preview[side];
    return data === null ? [] : [{ alt: side === "before" ? "Before" : "After", label: side === "before" ? "Before" : "After", src: `data:${preview.mime};base64,${data}` }];
  });
  return <WorkbenchImageStage images={images} variant="pane" />;
}
