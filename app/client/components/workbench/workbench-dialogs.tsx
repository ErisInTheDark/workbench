/*
 * Exports:
 * - WorkbenchDialogProps: the shared workbench dialog shell's props.
 * - WorkbenchDialog: the shared modal shell, portaled to its owner document's body so transformed ancestors (the mobile pane
 *   track) cannot move it off screen.
 */
"use client";

import type { ReactNode, Ref } from "react";
import { createPortal } from "react-dom";
import { useOwnerDocument } from "../ui/owner-document";

export interface WorkbenchDialogProps {
  actions: ReactNode;
  children: ReactNode;
  dialogRef?: Ref<HTMLDivElement>;
  eyebrow: string;
  id: string;
  isOpen?: boolean;
  onBackdropClick?: () => void;
  summaryId?: string;
  title: string;
  titleId: string;
}

export function WorkbenchDialog ({
  actions,
  children,
  dialogRef,
  eyebrow,
  id,
  isOpen,
  onBackdropClick,
  summaryId,
  title,
  titleId,
}: WorkbenchDialogProps) {
  const owner = useOwnerDocument();
  return createPortal(
    <div
      ref={dialogRef}
      id={id}
      hidden={typeof isOpen === "boolean" ? !isOpen : true}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={summaryId}
      data-workbench-dialog="true"
      className="fixed inset-0 z-40 flex items-center justify-center bg-[color-mix(in_srgb,var(--bg)_74%,transparent)] px-5 backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onBackdropClick?.();
        }
      }}
    >
      <div className="w-full max-w-md rounded-[1.4rem] bg-[color-mix(in_srgb,var(--bg)_92%,transparent)] [--fg-bg:color-mix(in_srgb,var(--bg)_98%,var(--app-bg-solid))] px-5 py-4 shadow-float">
        <p className="m-0 text-[0.84rem] tracking-[0.02em] text-fg/muted">{eyebrow}</p>
        <h2 id={titleId} className="mt-0.5 text-base font-semibold leading-tight">
          {title}
        </h2>
        {children}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {actions}
        </div>
      </div>
    </div>,
    owner.document().body,
  );
}
