/*
 * Exports:
 * - default WorkbenchImageFileView: one project image file on the image stage, as on disk. When its sealed version
 *   differs, a Diff toggle shows sealed and now side by side.
 */
"use client";

import { useEffect, useState } from "react";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import Toggle from "../../ui/Toggle";
import WorkbenchLoadingSpinner from "../WorkbenchLoadingSpinner";
import { getWorkbenchProjectImageUrl, resolveWorkbenchDaemonAssetOrigin } from "../WorkbenchWorkspaceContext";
import WorkbenchImageStage, { type ImageStageImage } from "./WorkbenchImageStage";

type Loaded = { now: string; sealed: string | null };

async function fetchBytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Loading the image failed (${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

function sameBytes(left: Uint8Array<ArrayBuffer>, right: Uint8Array<ArrayBuffer>) {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

export default function WorkbenchImageFileView({ location, path }: { location: ProjectLocationReference | null; path: string }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [diffShown, setDiffShown] = useState(true);

  useEffect(() => {
    if (!location) return;
    const origin = resolveWorkbenchDaemonAssetOrigin({ kind: "source", daemonId: location.daemonId });
    const url = (version: "disk" | "head") => getWorkbenchProjectImageUrl(location.projectId, path, version, origin);
    const disk = url("disk");
    const head = url("head");
    if (!disk || !head) return;
    const controller = new AbortController();
    const urls: string[] = [];
    const objectUrl = (bytes: Uint8Array<ArrayBuffer>) => {
      const created = URL.createObjectURL(new Blob([bytes]));
      urls.push(created);
      return created;
    };
    setLoaded(null);
    setError("");
    void Promise.all([fetchBytes(disk, controller.signal), fetchBytes(head, controller.signal)]).then(([now, sealed]) => {
      if (!now) throw new Error("This image isn't on disk.");
      setLoaded({ now: objectUrl(now), sealed: sealed && !sameBytes(now, sealed) ? objectUrl(sealed) : null });
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Loading the image failed.");
    });
    return () => {
      controller.abort();
      for (const created of urls) URL.revokeObjectURL(created);
    };
  }, [location, path]);

  if (error) return <p role="alert" className="py-8 text-danger">{error}</p>;
  if (!loaded) return <WorkbenchLoadingSpinner label="Loading file" />;
  const images: ImageStageImage[] = loaded.sealed && diffShown
    ? [{ alt: `${path} as sealed`, label: "Sealed", src: loaded.sealed }, { alt: `${path} now`, label: "Now", src: loaded.now }]
    : [{ alt: path, src: loaded.now }];
  return (
    <div className="flex min-w-0 flex-col gap-1.5 py-1.5" data-image-file-path={path}>
      {loaded.sealed ? <div className="flex"><Toggle display="word" label="Diff" tooltip={false} pressed={diffShown} onChange={setDiffShown} /></div> : null}
      <WorkbenchImageStage images={images} variant="pane" />
    </div>
  );
}
