/* Exports: default ThreadLocalImage shows an image file as it is on disk now, through its thread's daemon, and its fallback (nothing by default) once it is gone. */
"use client";

import { useState, type ReactNode } from "react";
import { getWorkbenchLocalImageUrl, useWorkbenchDaemonAssetOrigin } from "../WorkbenchWorkspaceContext";
import ThreadLightboxImage from "./ThreadLightboxImage";

export default function ThreadLocalImage({ alt, fallback = null, path }: { alt: string; fallback?: ReactNode; path: string }) {
  const src = getWorkbenchLocalImageUrl(path, useWorkbenchDaemonAssetOrigin());
  const [missing, setMissing] = useState(false);
  if (!src || missing) return fallback;
  return (
    <ThreadLightboxImage
      alt={alt}
      imageClassName="h-auto max-h-[16rem] w-auto max-w-full object-contain"
      src={src}
      onError={() => setMissing(true)}
    />
  );
}
