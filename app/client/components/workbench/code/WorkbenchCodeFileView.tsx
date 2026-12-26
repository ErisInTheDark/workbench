/*
 * Exports:
 * - default WorkbenchCodeFileView: one code file in the app, edited in the line editor with coloured tokens. Its changes
 *   since sealed show as the diff in the editor (unified or split, with line picking) or as gutter markers only; a sticky
 *   toolbar holds the shared Display menu, undo, redo, save and revert.
 */
"use client";

import { useMemo, useState, type KeyboardEvent } from "react";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { codeTokens } from "../../../workbench/code/code-tokens";
import useDiffPreference from "../../../workbench/git/diff-preference";
import { changeSummary } from "../../../workbench/file/line-diff";
import textFileDocumentPort from "../../../workbench/file/text-file-document-port";
import useFileDocument from "../../../workbench/file/use-file-document";
import useTextFileDocument from "../../../workbench/file/use-text-file-document";
import { WORKBENCH_STICKY_CHROME_ATTRIBUTE } from "../../../workbench/workbench-dom";
import IconButton from "../../ui/IconButton";
import WorkbenchDisplayMenu from "../display/WorkbenchDisplayMenu";
import WorkbenchFileActions from "../file-actions/WorkbenchFileActions";
import useStickyTopBelowChrome from "../layout/use-sticky-top-below-chrome";
import { ResetIcon } from "../workbench-icons";
import WorkbenchLoadingSpinner from "../WorkbenchLoadingSpinner";
import WorkbenchLineEditor, { type WorkbenchLineEditorPicking } from "./WorkbenchLineEditor";

const TYPING_COALESCE = { key: "typing", windowMs: 1000 };

export default function WorkbenchCodeFileView({ location, path, picking }: {
  location: ProjectLocationReference | null;
  path: string;
  /** The picked lines of the file's diff, by the line ids of its whole-file diff, which the composer's chips read. */
  picking?: WorkbenchLineEditorPicking;
}) {
  const file = useFileDocument(location, path);
  const port = useMemo(() => file.document ? textFileDocumentPort(file.document) : null, [file.document]);
  const { controller, state } = useTextFileDocument(port);
  const base = file.snapshot.data?.headContent ?? null;
  const [preference] = useDiffPreference();
  // A file opens showing its changes; the switch hides the diff down to gutter markers, like vscode's.
  const [diffShown, setDiffShown] = useState(true);
  const ready = state.status === "ready";
  const sticky = useStickyTopBelowChrome(ready);
  const summary = useMemo(() => base === null || base === state.content ? null : changeSummary(base, state.content), [base, state.content]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === "s") {
      event.preventDefault();
      void controller?.save();
    } else if (key === "z" || key === "y") {
      event.preventDefault();
      if (key === "y" || event.shiftKey) controller?.redo();
      else controller?.undo();
    }
  }

  if (state.status === "failed") return <p role="alert" className="py-8 text-danger">{state.error}</p>;
  if (!ready) return <WorkbenchLoadingSpinner label="Loading file" />;

  return (
    <div className="flex min-h-full min-w-0 flex-col" data-code-file-path={path} onKeyDown={handleKeyDown}>
      <div
        ref={sticky.ref}
        className="sticky z-[9] flex flex-wrap items-center gap-1.5 py-1.5"
        style={{ top: sticky.top }}
        {...{ [WORKBENCH_STICKY_CHROME_ATTRIBUTE]: "" }}
      >
        <div
          aria-hidden="true"
          // As wide as the rows' tints, which bleed past the text through the pane's padding.
          className="pointer-events-none absolute -inset-x-6 -top-6 -bottom-6 -z-10 bg-[linear-gradient(to bottom, var(--app-bg-solid) calc(100% - var(--spacing) * 6), transparent)]"
        />
        <WorkbenchDisplayMenu id="code-display" text changes={summary ? { shown: diffShown, onShow: setDiffShown, ...summary } : null} />
        <span className="ml-auto">
          <WorkbenchFileActions
            history={{ canUndo: state.canUndo, canRedo: state.canRedo, onUndo: () => controller?.undo(), onRedo: () => controller?.redo() }}
            reset={<IconButton label="Revert to saved" tooltip="Revert to saved (undoable)" size="small" display="hover-border" tone="danger"
              disabled={!state.dirty} onClick={() => controller?.revert()}><ResetIcon size={16} /></IconButton>}
            save={{ onSave: () => { void controller?.save(); }, saveDisabled: !state.dirty || state.saving, saving: state.saving }}
          />
        </span>
      </div>
      {state.conflict ? (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-[0.9rem] bg-danger/10 px-3 py-2 text-[0.84rem] text-danger">
          <span className="mr-auto">{state.conflict}</span>
          <button type="button" className="rounded-lg px-2 py-1 hover:bg-danger/10" onClick={() => { void controller?.reloadFromDisk(); }}>Reload from disk</button>
          <button type="button" className="rounded-lg px-2 py-1 hover:bg-danger/10" onClick={() => { void controller?.save({ force: true }); }}>Overwrite anyway</button>
          <button type="button" className="rounded-lg px-2 py-1 text-fg/muted hover:bg-fg/5" onClick={() => controller?.dismissConflict()}>Keep editing</button>
        </div>
      ) : null}
      {/* The code takes the pane's full width, its padding included: an editor wants every column it can get. */}
      <div className="-mx-(--dock-pad-x,0px) min-w-0">
        <WorkbenchLineEditor
          ariaLabel={`${path} source`}
          base={base}
          highlight={codeTokens}
          identity={`code:${path}`}
          layout={diffShown ? preference.layout === "split" ? "split" : "unified" : "markers"}
          onChange={value => controller?.edit(value, { coalesce: TYPING_COALESCE })}
          onRedo={() => controller?.redo()}
          onUndo={() => controller?.undo()}
          path={path}
          picking={picking}
          value={state.content}
          whitespace={preference.whitespace}
          wrap={preference.wrap}
        />
      </div>
    </div>
  );
}
