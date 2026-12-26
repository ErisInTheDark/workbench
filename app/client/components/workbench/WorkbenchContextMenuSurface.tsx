/*
 * Exports:
 * - WorkbenchContextMenuSurfaceProps: active menu placement and dismissal inputs.
 * - selectWorkbenchContextMenuControl: dispatch an enabled grouped control with its dismissal policy.
 * - default WorkbenchContextMenuSurface: render action rows (optionally hold-to-confirm), separators, accessible grouped icon
 *   controls or radio and checkbox rows, and checklist trees, under a touch hold's lifted element and its hover content.
 */
"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { getWorkbenchThreadStatusControlClassName } from "./workbench-thread-status-colors";
import HoldConfirmationRail from "../ui/HoldConfirmationRail";
import HoldConfirmModifierMarker from "../ui/HoldConfirmModifierMarker";
import LiftedElement from "../ui/LiftedElement";
import { useOwnerDocument } from "../ui/owner-document";
import { TOUCH_PRESS_SCROLLABLE_ATTRIBUTE, type TouchPressLift } from "../ui/touch-press";
import useHoldToConfirm, { useHoldFill } from "../ui/use-hold-to-confirm";
import type {
  WorkbenchContextMenuAction, WorkbenchContextMenuControl, WorkbenchContextMenuControlGroup, WorkbenchContextMenuDefinition,
} from "./WorkbenchContextMenuContext";
import WorkbenchMenuSurface from "./WorkbenchMenuSurface";
import WorkbenchMenuAction from "./WorkbenchMenuAction";
import { WorkbenchCheckboxMarker } from "./WorkbenchCheckbox";
import { readDelegatedTooltip, tooltip, tooltipAnchorChain } from "../ui/tooltip-attributes";

const CONTEXT_MENU_VIEWPORT_PADDING = 8;

export interface WorkbenchContextMenuSurfaceProps {
  generation: number;
  lift?: TouchPressLift | null;
  menu: WorkbenchContextMenuDefinition;
  onClose: () => void;
  x: number;
  y: number;
}

function clampMenuPosition(value: number, size: number, viewportSize: number) {
  return Math.max(
    CONTEXT_MENU_VIEWPORT_PADDING,
    Math.min(value, viewportSize - size - CONTEXT_MENU_VIEWPORT_PADDING),
  );
}

const controlClassName = "relative inline-flex h-12 md:h-9 min-w-0 flex-1 items-center justify-center rounded-xl border border-[color-mix(in_srgb,var(--text)_10%,transparent)] text-fg/muted transition-[background-color,border-color,color,opacity] hover:bg-accent-soft hover:text-accent focus-visible:bg-accent-soft focus-visible:text-accent focus-visible:outline-none disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:!text-fg/muted disabled:hover:!text-fg/muted data-[checked=true]:border-[color-mix(in_srgb,currentColor_55%,transparent)] data-[checked=true]:bg-[color-mix(in_srgb,currentColor_12%,transparent)] data-[checked=true]:text-accent data-[checked=true]:hover:bg-[color-mix(in_srgb,currentColor_16%,transparent)] data-[checked=true]:focus-visible:bg-[color-mix(in_srgb,currentColor_16%,transparent)]";

function getControlToneClassName(tone: WorkbenchContextMenuControl["tone"]) {
  if (tone === "danger") return "!text-danger hover:!text-danger focus-visible:!text-danger";
  if (tone === "default") return "";
  return getWorkbenchThreadStatusControlClassName(tone);
}

export function selectWorkbenchContextMenuControl(
  group: WorkbenchContextMenuControlGroup,
  control: WorkbenchContextMenuControl,
  onClose: () => void,
) {
  if (control.disabled) return;
  if (group.closeOnSelect !== false) onClose();
  control.onSelect();
}

/** Hold-to-confirm actions fill a rail along their bottom edge while held, and select only once it fills; in modifier mode a hovered row shows the diamond at its end. */
function ContextMenuActionRow({ action, onClose }: { action: WorkbenchContextMenuAction; onClose: () => void }) {
  const hold = useHoldToConfirm(action.holdToConfirmMs, Boolean(action.disabled));
  const fill = useHoldFill(hold.holding !== null);
  const danger = action.tone === "danger";
  return (
    <WorkbenchMenuAction
      {...hold.buttonProps({
        onClick: () => {
          if (action.disabled) return;
          onClose();
          action.onSelect();
        },
      })}
      disabled={action.disabled}
      data-hold-filled={hold.enabled && fill.filled ? "true" : undefined}
      data-tone={action.tone ?? "default"}
      className={hold.enabled ? `
        group/hold relative isolate touch-none select-none overflow-hidden touch-callout-none
        hold-filled:![color:var(--app-bg-solid)] hold-filled:duration-200 hold-filled:ease-hold
        ${danger
          ? "[--hold-rail-fill:var(--danger)] [--hold-rail-track:color-mix(in_srgb,var(--danger)_18%,transparent)]"
          : "[--hold-rail-fill:var(--accent)] [--hold-rail-track:color-mix(in_srgb,var(--text)_10%,transparent)]"}
      ` : ""}
    >
      {action.icon ? <span className="inline-flex size-4 shrink-0 items-center justify-center">{action.icon}</span> : null}
      <span className="min-w-0 truncate">{action.label}</span>
      {hold.marker ? <span className="ml-auto inline-flex pl-3"><HoldConfirmModifierMarker nudges={hold.nudges} pointed /></span> : null}
      {hold.enabled ? <HoldConfirmationRail fill={fill} holding={hold.holding !== null} progress={hold.progressProps} /> : null}
    </WorkbenchMenuAction>
  );
}

export default function WorkbenchContextMenuSurface({
  generation,
  lift = null,
  menu,
  onClose,
  x,
  y,
}: WorkbenchContextMenuSurfaceProps) {
  const owner = useOwnerDocument();
  const backdropRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) {
      setPosition({ left: x, top: y });
      return;
    }

    const rect = element.getBoundingClientRect();
    const view = owner.window();
    setPosition({
      left: clampMenuPosition(x, rect.width, view.innerWidth),
      top: clampMenuPosition(y, rect.height, view.innerHeight),
    });
  }, [generation, owner, x, y]);

  useEffect(() => {
    const view = owner.window();
    // The finger that held the menu open is still down and wobbles; only a touch begun after opening means scrolling away.
    const freshTouches = new Set<number>();

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node;
      if (backdropRef.current?.contains(target)) return;
      if (!menuRef.current?.contains(target)) onClose();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }

    function handleTouchStart(event: TouchEvent) {
      for (const touch of Array.from(event.changedTouches)) freshTouches.add(touch.identifier);
    }

    function handleTouchEnd(event: TouchEvent) {
      for (const touch of Array.from(event.changedTouches)) freshTouches.delete(touch.identifier);
    }

    function handleScrollIntent(event: TouchEvent | WheelEvent) {
      if (menuRef.current?.contains(event.target as Node)) return;
      if ("changedTouches" in event && !Array.from(event.changedTouches).some(touch => freshTouches.has(touch.identifier))) return;
      onClose();
    }

    view.addEventListener("pointerdown", handlePointerDown, true);
    view.addEventListener("keydown", handleKeyDown);
    view.addEventListener("resize", onClose);
    view.addEventListener("touchstart", handleTouchStart, { capture: true, passive: true });
    view.addEventListener("touchend", handleTouchEnd, { capture: true, passive: true });
    view.addEventListener("touchcancel", handleTouchEnd, { capture: true, passive: true });
    view.addEventListener("touchmove", handleScrollIntent, { capture: true, passive: true });
    view.addEventListener("wheel", handleScrollIntent, { capture: true, passive: true });
    return () => {
      view.removeEventListener("pointerdown", handlePointerDown, true);
      view.removeEventListener("keydown", handleKeyDown);
      view.removeEventListener("resize", onClose);
      view.removeEventListener("touchstart", handleTouchStart, true);
      view.removeEventListener("touchend", handleTouchEnd, true);
      view.removeEventListener("touchcancel", handleTouchEnd, true);
      view.removeEventListener("touchmove", handleScrollIntent, true);
      view.removeEventListener("wheel", handleScrollIntent, true);
    };
  }, [onClose, owner]);

  const liftedDetails = useMemo(() => lift
    ? tooltipAnchorChain(lift.target)
      .filter(anchor => lift.element.contains(anchor))
      .map(anchor => readDelegatedTooltip(anchor)?.content)
      .filter(content => content !== undefined && content !== null && content !== "")
    : [], [lift]);

  return (
    <>
      <button
        ref={backdropRef}
        type="button"
        aria-label="Close context menu"
        className="pointer-events-none fixed inset-0 z-50 cursor-default border-0 bg-transparent p-0 coarse-touch:pointer-events-auto coarse-touch:[background: color-mix(in srgb, var(--app-bg-solid), transparent 10%)]"
        tabIndex={-1}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        onPointerDown={(event) => event.stopPropagation()}
      />
      <WorkbenchMenuSurface
        ref={menuRef}
        aria-label={menu.label}
        {...{ [TOUCH_PRESS_SCROLLABLE_ATTRIBUTE]: "" }}
        className={`
          left-(--context-menu-left) top-(--context-menu-top)
          min-w-48 max-w-[min(18rem,calc(100vw-1rem))]
          pb-[calc(0.25rem+min(0.75rem,var(--workbench-safe-area-bottom,0px)))]
          coarse-touch:bottom-0 coarse-touch:left-0 coarse-touch:right-0 coarse-touch:top-auto
          coarse-touch:w-full coarse-touch:max-w-none
          coarse-touch:overflow-y-auto coarse-touch:overscroll-contain coarse-touch:rounded-b-none
          ${lift ? "coarse-touch:max-h-[80dvh]" : "coarse-touch:max-h-[50dvh]"}
        `}
        style={{
          "--context-menu-left": `${position.left}px`,
          "--context-menu-top": `${position.top}px`,
        } as CSSProperties}
      >
      {lift ? (
        <div className="flex flex-col gap-2 px-2 pb-2 pt-1">
          <LiftedElement
            element={lift.element}
            maxHeightPx={owner.window().innerHeight * 0.3}
            className="mx-auto rounded-[0.8rem] bg-(--app-bg-solid) shadow-float"
          />
          {liftedDetails.map((content, index) => (
            <div key={index} className="rounded-[0.8rem] bg-fg/4 px-3 py-2 text-[0.82rem] text-text">{content}</div>
          ))}
        </div>
      ) : null}
      {lift && menu.items.length ? <div role="separator" className="mx-2 mb-1 border-t border-[color-mix(in_srgb,var(--text)_10%,transparent)]" /> : null}
      {menu.items.map((item) => {
        if (item.kind === "separator") {
          return <div key={item.id} role="separator" className="mx-2 my-1 border-t border-[color-mix(in_srgb,var(--text)_10%,transparent)]" />;
        }

        if (item.kind === "checklist-tree") {
          return (
            <div key={item.id} className="py-1" role="group" aria-label={item.label}>
              <div className="px-3 pb-1 pt-1 text-[0.65rem] font-semibold uppercase tracking-[0.16em] text-fg/muted">{item.label}</div>
              <div className="scrollbar-hover-reveal max-h-60 overflow-y-auto overscroll-contain">
                {item.groups.map((group) => {
                  const enabled = group.items.filter((entry) => !entry.disabled);
                  const checkedCount = group.items.filter((entry) => entry.checked).length;
                  const groupChecked = checkedCount === group.items.length;
                  const mixed = checkedCount > 0 && !groupChecked;
                  // Ticking a group shows every folder; unticking hides only what may be hidden.
                  const targets = (groupChecked ? enabled.filter((entry) => entry.checked) : group.items.filter((entry) => !entry.checked))
                    .map((entry) => entry.id);
                  return (
                    <div key={group.id}>
                      <WorkbenchMenuAction
                        role="menuitemcheckbox"
                        aria-checked={mixed ? "mixed" : groupChecked}
                        disabled={!targets.length}
                        className="!py-1.5"
                        onClick={() => item.onToggle(targets, !groupChecked)}
                      >
                        <WorkbenchCheckboxMarker checked={groupChecked} indeterminate={mixed} disabled={!targets.length} />
                        <span className="min-w-0 flex-1 truncate font-medium text-text">{group.label}</span>
                      </WorkbenchMenuAction>
                      {group.items.map((entry) => (
                        <WorkbenchMenuAction
                          key={entry.id}
                          role="menuitemcheckbox"
                          aria-checked={entry.checked}
                          disabled={entry.disabled}
                          {...tooltip(entry.tooltip, { placement: "right" })}
                          className="!py-1.5 pl-9"
                          onClick={() => { if (!entry.disabled) item.onToggle([entry.id], !entry.checked); }}
                        >
                          <WorkbenchCheckboxMarker checked={entry.checked} disabled={entry.disabled} />
                          <span className="min-w-0 flex-1 truncate" {...tooltip(entry.label, { placement: "right", whenClipped: true })}>{entry.label}</span>
                          {entry.note ? <span className="shrink-0 text-[0.7rem] text-fg/muted">{entry.note}</span> : null}
                        </WorkbenchMenuAction>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }

        if (item.kind === "control-group") {
          const role = item.presentation === "actions" ? "menuitem" : item.presentation === "connected" ? "menuitemradio" : "menuitemcheckbox";
          return (
            <div key={item.id} className="px-2 py-1.5" role="group" aria-label={item.label}>
              <div className="mb-1 flex items-baseline gap-1.5 px-1">
                <span className="text-[0.65rem] font-semibold uppercase tracking-[0.16em] text-fg/muted">{item.label}</span>
                {item.labelEnd}
              </div>
              <div className="flex w-full items-center gap-1">
                {item.controls.map((control) => (
                  <button
                    key={control.id}
                    type="button"
                    role={role}
                    aria-checked={item.presentation === "actions" ? undefined : control.checked}
                    aria-label={control.label}
                    {...control.tooltip === false ? {} : tooltip(control.tooltip ? <span className="flex flex-col"><span className="font-medium">{control.label}</span><span className="text-fg/muted">{control.tooltip}</span></span> : control.label)}
                    disabled={control.disabled}
                    data-checked={control.checked}
                    data-tone={control.tone ?? "default"}
                    className={`enabled:cursor-pointer ${controlClassName} ${getControlToneClassName(control.tone)}`}
                    onClick={() => selectWorkbenchContextMenuControl(item, control, onClose)}
                  >
                    <span className="inline-flex size-4 items-center justify-center">{control.icon}</span>
                  </button>
                ))}
              </div>
            </div>
          );
        }

        return <ContextMenuActionRow key={item.id} action={item} onClose={onClose} />;
      })}
      </WorkbenchMenuSurface>
    </>
  );
}
