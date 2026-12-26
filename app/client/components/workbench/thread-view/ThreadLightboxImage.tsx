/*
 * Exports:
 * - ThreadImageLightbox: a portal-isolated, document-level image lightbox: the image stage filling the screen, closed by
 *   Escape, X or a press outside the image.
 * - default ThreadLightboxImage: render a thumbnail button that opens ThreadImageLightbox.
 */
"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import IconButton from "../../ui/IconButton";
import { useOwnerDocument } from "../../ui/owner-document";
import WorkbenchImageStage from "../image/WorkbenchImageStage";
import { XIcon } from "../workbench-icons";

function joinClasses(...values: Array<string | undefined>) {
  return values.filter(Boolean).join(" ");
}

function ThreadLightbox({ alt, onClose, src }: { alt: string; onClose: () => void; src: string }) {
  const owner = useOwnerDocument();

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    const frame = owner.window();
    frame.addEventListener("keydown", handleKeyDown);
    return () => frame.removeEventListener("keydown", handleKeyDown);
  }, [onClose, owner]);

  return (
    <div
      aria-label={alt}
      aria-modal="true"
      className="fixed inset-0 z-50 bg-[color-mix(in_srgb,var(--bg)_74%,transparent)] backdrop-blur-sm"
      role="dialog"
      onClick={event => event.stopPropagation()}
      onContextMenu={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onPointerUp={event => event.stopPropagation()}
    >
      <WorkbenchImageStage images={[{ alt, src }]} variant="dialog" onDismiss={onClose} />
      <IconButton
        className="absolute right-4 top-4 bg-[color-mix(in_srgb,var(--bg)_86%,transparent)]"
        label="Close image"
        onClick={onClose}
      >
        <XIcon size={16} />
      </IconButton>
    </div>
  );
}

export function ThreadImageLightbox({ alt, onClose, src }: { alt: string; onClose: () => void; src: string }) {
  const owner = useOwnerDocument();
  const lightbox = <ThreadLightbox alt={alt} src={src} onClose={onClose} />;
  return typeof document === "undefined" ? lightbox : createPortal(lightbox, owner.document().body);
}

export default function ThreadLightboxImage({
  alt,
  buttonClassName,
  imageClassName,
  onError,
  src,
}: {
  alt: string;
  buttonClassName?: string;
  imageClassName?: string;
  /** The image failed to load; the caller decides whether anything shows instead. */
  onError?: () => void;
  src: string;
}) {
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        className={joinClasses(
          "block overflow-hidden rounded-[1rem] bg-[color-mix(in_srgb,var(--text)_4%,transparent)] text-left transition hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft",
          buttonClassName,
        )}
        onClick={() => {
          setIsLightboxOpen(true);
        }}
      >
        <img
          src={src}
          alt={alt}
          className={joinClasses(
            "block max-w-full",
            imageClassName,
          )}
          onError={onError}
        />
      </button>

      {isLightboxOpen ? <ThreadImageLightbox alt={alt} src={src} onClose={() => setIsLightboxOpen(false)} /> : null}
    </>
  );
}
