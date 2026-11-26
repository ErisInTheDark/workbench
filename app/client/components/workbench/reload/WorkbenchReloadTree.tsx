/*
 * Exports:
 * - default WorkbenchReloadTree: a device's dirty scopes nested under their nearest dirty ancestor, collapsed to roots, each
 *   row picked for the device's selected reload; a picked row covers everything beneath it, and with nothing picked every
 *   row shows as faintly included. Rows opening and closing animate their children.
 */
"use client";

import { useState } from "react";

import type { ReloadDirtNode } from "workbench-shared/reload/reload-dirt-tree";
import { tooltip } from "../../ui/tooltip-attributes";
import WorkbenchCheckbox from "../WorkbenchCheckbox";
import { ChevronDownIcon } from "../workbench-icons";
import ReloadImpactChips from "./ReloadImpactChips";
import TickText from "../../ui/TickText";
import { swapMotionClassName } from "../../../tailwind/enter-motion-classes";
import useSidebarMotion from "../sidebar/use-sidebar-motion";
import { reloadImpact } from "./reload-device";

interface TreeProps {
  disabled: boolean;
  /** Nothing is picked, so the device reloads every row; a click starts picking. */
  everything: boolean;
  pendingScopes: ReadonlySet<string>;
  picked: ReadonlySet<string>;
  onPick(scope: string, picked: boolean): void;
}

/** A child named under its parent reads as the remaining suffix, such as `/tools` under `server:codex`. */
function nodeLabel(node: ReloadDirtNode, parent: ReloadDirtNode | null) {
  const name = node.scope.scope;
  return parent && name.startsWith(`${parent.scope.scope}/`) ? name.slice(parent.scope.scope.length) : name;
}

function TreeNode({ node, parent, depth, covered, ...props }: TreeProps & {
  node: ReloadDirtNode;
  parent: ReloadDirtNode | null;
  depth: number;
  /** A picked ancestor already reloads this row. */
  covered: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Each row owns its open state, so each row animates its own children.
  const motion = useSidebarMotion();
  const { scope } = node;
  const pending = props.pendingScopes.has(scope.scope);
  const picked = props.picked.has(scope.scope);
  return (
    <li ref={motion.container} className="relative" {...motion.motionKey(`scope:${scope.scope}`)}>
      <div ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
      <div
        className="flex min-h-7 items-center gap-1 rounded-lg pr-0.5 hover:bg-fg/3"
        style={{ paddingLeft: `${depth * 0.85}rem` }}
      >
        <button
          aria-expanded={node.children.length ? open : undefined}
          aria-label={open ? `Collapse ${scope.scope}` : `Expand ${scope.scope}`}
          className="flex size-5 shrink-0 items-center justify-center rounded text-fg/muted enabled:hover:text-text disabled:opacity-0"
          disabled={!node.children.length}
          onClick={() => setOpen(!open)}
          type="button"
        >
          <ChevronDownIcon className={`transition-transform ${open ? "" : "-rotate-90"}`} size={12} />
        </button>
        <WorkbenchCheckbox
          checked={picked || covered || props.everything}
          className={`shrink-0 px-1! py-0.5! ${props.everything ? "opacity-45 hover:opacity-100" : ""}`}
          disabled={props.disabled || covered}
          label={<span className="sr-only">Reload {scope.scope}</span>}
          onChange={next => props.onPick(scope.scope, props.everything || next)}
        />
        <span
          className={`
            min-w-0 truncate text-[0.8rem] text-text
            ${depth === 0 ? "font-medium" : ""}
            ${pending ? "animate-pulse" : ""}
          `}
          {...tooltip(<span className="block max-w-60">{scope.description}</span>, { placement: "right" })}
        >
          {nodeLabel(node, parent)}
        </span>
        <ReloadImpactChips impact={reloadImpact([scope])} named={false} />
        {node.children.length && !open ? (
          <TickText className={`shrink-0 text-[0.72rem] text-fg/muted ${swapMotionClassName}`} text={`+${node.size - 1}`} />
        ) : null}
      </div>
      {open && node.children.length ? (
        <ul className="m-0 list-none p-0">
          {node.children.map(child => (
            <TreeNode
              covered={covered || picked}
              depth={depth + 1}
              key={child.scope.scope}
              node={child}
              parent={node}
              {...props}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export default function WorkbenchReloadTree({ nodes, ...props }: TreeProps & { nodes: readonly ReloadDirtNode[] }) {
  return (
    <ul className="m-0 list-none p-0">
      {nodes.map(node => <TreeNode covered={false} depth={0} key={node.scope.scope} node={node} parent={null} {...props} />)}
    </ul>
  );
}
