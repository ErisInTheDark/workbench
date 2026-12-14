/*
 * Exports:
 * - default ComposerAttachments: shared image previews and file tiles with numbered reference handles and removal.
 * - ComposerAttachmentPreview: one attachment's preview alone: an image, or a file tile naming the file.
 */
import type { WorkbenchThreadComposerAttachmentDraft } from "workbench-shared/types";
import { attachmentReferenceDragType } from "workbench-shared/workbench/thread/attachment-references";
import { needsSaveBeforeSend } from "../../../workbench/thread/composer-attachments";
import ThreadLightboxImage from "./ThreadLightboxImage";
import { FileIcon, XIcon } from "../workbench-icons";
import LoaderIcon from "../LoaderIcon";
import { tooltip } from "../../ui/tooltip-attributes";
import { formatByteSize } from "./thread-view-formatters";

export function ComposerAttachmentPreview({ attachment, className, index, size }: {
  attachment: WorkbenchThreadComposerAttachmentDraft;
  className: string;
  index: number;
  size: "small" | "large";
}) {
  if (attachment.kind !== "file" && attachment.kind !== "projectFile") {
    return <ThreadLightboxImage alt={`Attached image ${index + 1}`} buttonClassName={className}
      imageClassName="h-full w-full object-cover" src={attachment.url} />;
  }
  const detail = attachment.kind === "projectFile" ? "project file" : formatByteSize(attachment.bytes);
  return (
    <span aria-label={`Attached file ${index + 1}, ${attachment.name}, ${detail}`} className={`
      flex flex-col items-center justify-center gap-1 overflow-hidden bg-fg/6 px-2 text-fg/muted
      ${className}
    `}>
      {needsSaveBeforeSend(attachment) ? <LoaderIcon size={size === "large" ? 22 : 16} /> : <FileIcon size={size === "large" ? 22 : 16} />}
      {size === "large" ? <>
        <span className="block w-full truncate text-center text-[0.76em] text-text" {...tooltip(attachment.name, { whenClipped: true })}>
          {attachment.name}
        </span>
        <span className="text-[0.7em]">{detail}</span>
      </> : null}
    </span>
  );
}

export default function ComposerAttachments({ attachments, compact, disabled, onRemove, onReference }: {
  attachments: readonly WorkbenchThreadComposerAttachmentDraft[];
  compact?: boolean;
  disabled?: boolean;
  onRemove?: (id: string) => void;
  onReference?: (number: number) => void;
}) {
  return <div className="flex flex-wrap gap-3">
    {attachments.map((attachment, index) => <div key={attachment.id} className={`relative ${compact ? "h-16 w-16" : "h-24 w-24"}`}>
      <ComposerAttachmentPreview attachment={attachment} className="h-full w-full rounded-[0.95rem]" index={index}
        size={compact ? "small" : "large"} />
      <button type="button" disabled={disabled || !onReference} draggable={!disabled && Boolean(onReference)}
        aria-label={`Mention attachment ${index + 1}`} {...tooltip(`Mention attachment ${index + 1}`)}
        className="
          absolute top-1.5 left-1.5 z-10 inline-flex h-7 min-w-7 items-center justify-center rounded-full px-1.5
          text-sm font-medium text-black/65 cursor-grab transition
          hover:(bg-[color-mix(in srgb, var(--bg) 82%, transparent)] text-text shadow-sm)
          focus-visible:(bg-[color-mix(in srgb, var(--bg) 82%, transparent)] text-text outline-none ring-2 ring-accent-soft)
          active:cursor-grabbing
        "
        onClick={() => onReference?.(index + 1)}
        onDragStart={event => {
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData(attachmentReferenceDragType, String(index + 1));
          event.dataTransfer.setData("text/plain", `#[attach:${index + 1}]`);
        }}>#{index + 1}</button>
      {onRemove && <button type="button" disabled={disabled} aria-label={`Remove attachment ${index + 1}`}
        {...tooltip("Remove attachment")}
        className="absolute top-1.5 right-1.5 z-10 inline-flex h-7 w-7 items-center justify-center rounded-full bg-[color-mix(in srgb, var(--bg) 82%, transparent)] text-text shadow-sm transition hover:bg-[color-mix(in srgb, var(--bg) 92%, transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
        onClick={() => onRemove(attachment.id)}><XIcon size={14} /></button>}
    </div>)}
  </div>;
}
