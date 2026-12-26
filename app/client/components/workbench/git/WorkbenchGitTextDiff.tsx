/* Exports: default WorkbenchGitTextDiff: the focused changeset file's text diff, with line picking where the changeset allows it. */
"use client";
import { useMemo } from "react";
import { describeWorkingTreeDiff } from "workbench-shared/workbench/git/working-tree-selection";
import { codeTokens } from "../../../workbench/code/code-tokens";
import useDiffPreference from "../../../workbench/git/diff-preference";
import WorkbenchLineEditor from "../code/WorkbenchLineEditor";
import { useGitChangeset } from "./WorkbenchGitChangesetProvider";

export default function WorkbenchGitTextDiff({ mode, whitespace, onShowWhitespace }: {
  mode: "unified" | "split"; whitespace: boolean; onShowWhitespace: () => void;
}) {
  const { changeset, snapshot } = useGitChangeset();
  const [{ wrap }] = useDiffPreference();
  const file = changeset.file;
  const model = useMemo(() => describeWorkingTreeDiff(snapshot.diff?.patch ?? ""), [snapshot.diff?.patch]);
  const pick = snapshot.selections.find(selection => selection.path === file?.path);
  const selected = useMemo(() => new Set(pick ? pick.lineIds ?? model.rows.filter(row => row.selectable).map(row => row.id) : []),
    [model, pick]);
  const setLines = changeset.setLines?.bind(changeset);
  const enabled = Boolean(file?.partial && !file.ownerIds?.length && !snapshot.busy);
  const picking = useMemo(() => setLines ? { selected, setLines, enabled } : undefined, [enabled, selected, setLines]);
  const path = file?.path ?? "";
  // Each file mounts its own diff, so a long file's grown row budget never carries over to the next one.
  return <WorkbenchLineEditor key={path} ariaLabel={`Changes to ${path}`} diff={model} highlight={codeTokens} identity={file?.identity ?? ""}
    layout={mode} path={path} picking={picking} whitespace={whitespace} wrap={wrap} onShowWhitespace={onShowWhitespace} />;
}
