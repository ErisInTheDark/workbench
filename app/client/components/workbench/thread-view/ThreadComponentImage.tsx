/*
 * Exports:
 * - ThreadComponentImageZoom: context saying whether skill component images below it open a lightbox; off by default.
 * - default ThreadComponentImage: a skill component's native img that opens ThreadImageLightbox on click where zoom is on.
 */
"use client";

import { createContext, useContext, useState, type ComponentProps, type KeyboardEvent, type MouseEvent } from "react";
import { ThreadImageLightbox } from "./ThreadLightboxImage";

export const ThreadComponentImageZoom = createContext(false);

export default function ThreadComponentImage(props: ComponentProps<"img">) {
  const zoom = useContext(ThreadComponentImageZoom);
  const [open, setOpen] = useState(false);
  const { src, alt, className } = props;
  if (!zoom || typeof src !== "string") return <img {...props} />;
  const label = alt || "Component image";

  // Component cards sit inside clickable activity rows; the zoom click is the image's alone.
  function openLightbox(event: MouseEvent<HTMLImageElement> | KeyboardEvent<HTMLImageElement>) {
    event.stopPropagation();
    event.preventDefault();
    setOpen(true);
  }

  return (
    <>
      <img
        {...props}
        alt={label}
        aria-haspopup="dialog"
        className={`${className ?? ""} cursor-zoom-in`}
        role="button"
        tabIndex={0}
        onClick={openLightbox}
        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") openLightbox(event); }}
      />
      {open ? <ThreadImageLightbox alt={label} src={src} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
