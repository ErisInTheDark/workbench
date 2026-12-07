/* Exports: default ThreadLocalImage shows an image file as it is on disk now, through its thread's daemon, and nothing once it is gone. */
"use client";

import { useState } from "react";
import { getWorkbenchLocalImageUrl, useWorkbenchDaemonAssetOrigin } from "../WorkbenchWorkspaceContext";
import ThreadLightboxImage from "./ThreadLightboxImage";

export default function ThreadLocalImage({ alt, path }: { alt: string; path: string }) {
  const src = getWorkbenchLocalImageUrl(path, useWorkbenchDaemonAssetOrigin());
  const [missing, setMissing] = useState(false);
  if (!src || missing) return null;
  return (
    <ThreadLightboxImage
      alt={alt}
      imageClassName="h-auto max-h-[16rem] w-auto max-w-full object-contain"
      src={src}
      onError={() => setMissing(true)}
    />
  );
}
