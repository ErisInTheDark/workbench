/*
 * Exports:
 * - ThreadMessageAttachmentsContext: the attachments of the message being drawn, in message order, which `#N` mentions
 *   number; absent outside one.
 * - default ThreadAttachmentMention: an inline `#N` attachment mention, previewing on hover the image or file it names.
 */
"use client";

import { createContext, useContext } from "react";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getInlineMentionMarkClassName } from "../../../workbench/thread/inline-mention-styles";
import { tooltip } from "../../ui/tooltip-attributes";
import FileKindIcon from "../file-kind-icon";
import { useProject } from "../use-projects";
import { ImageIcon } from "../workbench-icons";

type AttachmentPart = Extract<UserInput, { type: "image" | "localImage" | "file" }>;

export const ThreadMessageAttachmentsContext = createContext<readonly AttachmentPart[] | null>(null);

function leafName(path: string) {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

function AttachmentPreview({ attachment, number }: { attachment: AttachmentPart; number: number }) {
  const project = useProject.contextual();
  const name = attachment.type === "file" ? attachment.name : attachment.type === "localImage" ? leafName(attachment.path) : `Image ${number}`;
  const detail = attachment.type === "image" ? null : project?.displayPath(attachment.path) ?? attachment.path;
  const thumbnail = attachment.type === "image"
    ? <img alt="" className="block max-h-32 max-w-44 rounded-md object-contain" src={attachment.url} /> : null;
  const icon = attachment.type === "file" ? <FileKindIcon path={attachment.path} size={14} /> : <ImageIcon size={14} />;
  const label = (
    <span className="flex min-w-0 items-start gap-1.5">
      <span className="mt-0.5 inline-flex shrink-0 text-fg/muted">{icon}</span>
      <span className="min-w-0">
        <span className="block break-all font-medium text-text">{name}</span>
        {detail && detail !== name ? <span className="block break-all text-[0.74rem] text-fg/muted">{detail}</span> : null}
      </span>
    </span>
  );
  return <div className="flex max-w-[min(20rem,80vw)] min-w-0 flex-col gap-1.5 text-[0.82rem]">{thumbnail}{label}</div>;
}

export default function ThreadAttachmentMention({ number, text }: { number: number | null; text: string }) {
  const attachments = useContext(ThreadMessageAttachmentsContext);
  const attachment = number === null ? null : attachments?.[number - 1] ?? null;
  const hover = number === null ? "Removed attachment"
    : attachment ? <AttachmentPreview attachment={attachment} number={number} /> : `Attachment ${number}`;
  return (
    <span
      {...tooltip(hover, { interactive: false, placement: "top" })}
      className={`
        ${getInlineMentionMarkClassName("attachment")} rounded-[0.35rem] px-[0.34em] py-[0.08em]
        ${number === null ? "text-danger" : ""}
      `}
    >
      {number === null ? text : `#${number}`}
    </span>
  );
}
