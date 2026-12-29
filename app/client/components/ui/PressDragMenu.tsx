/*
 * Exports:
 * - default PressDragMenu: fit-content anchored menu (centred by default, opening above or below by room) with press-drag, click, touch and keyboard selection (right-click opens it when click is the trigger's action), an optional heading, and optional edge-to-edge item rows; shift+scroll over a single-choice menu's trigger steps its pick.
 *   Middle-clicking a row, or holding it on touch, calls `onAuxSelect`.
 * - PressDragMenuItem/PressDragMenuGroup: stable action and optional grouped navigation content, each group ending in an
 *   optional folded disclosure of more items; sections read from the trigger, so upward menus lay them out bottom-up.
 * - getPressDragGroupItems: items available from a saved-open group, with its folded tail while unfolded.
 */
"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ChevronIcon from "../workbench/ChevronIcon";
import DividerHeading from "./DividerHeading";
import { useOwnerDocument, viewportBounds } from "./owner-document";
import { getPressDragMenuPick, getPressDragTouchIntent, transitionPressDragMenu, type PressDragMenuEvent, type PressDragMenuState, type PressDragTouchIntent } from "./press-drag-menu-state";
import { tooltip } from "./tooltip-attributes";
import { useShiftWheelStep } from "./use-shift-wheel-step";
import { claimTouchPress, contributeTouchPress } from "./touch-press";
import { positionWorkbenchPopover } from "../workbench/workbench-popover-geometry";
import WorkbenchMenuAction from "../workbench/WorkbenchMenuAction";
import WorkbenchMenuSurface from "../workbench/WorkbenchMenuSurface";

export interface PressDragMenuItem {
  id: string;
  content: ReactNode;
  checked?: boolean;
}

export interface PressDragMenuGroup {
  id: string;
  label: string;
  navigation?: ReactNode;
  /** Drawn without its heading or fold toggle, as a menu's only section: folded items show, grouped at its end. */
  bare?: boolean;
  open?: boolean;
  /** Shown in place of an open group's items when it has none. */
  empty?: string;
  items: readonly PressDragMenuItem[];
  /** Items tucked into a disclosure ending the group, which the menu opens and closes. */
  folded?: { label: string; items: readonly PressDragMenuItem[] };
}

/** A group's pickable items: none while saved closed, its folded tail only while `foldedOpen`. */
export function getPressDragGroupItems (group: PressDragMenuGroup, foldedOpen = false): readonly PressDragMenuItem[] {
  if (group.open === false) return [];
  return foldedOpen && group.folded ? [...group.items, ...group.folded.items] : group.items;
}

const menuMaxWidth = 440;
const flushItemClassName = "p-0! overflow-hidden";


type MenuPlacement = { style: CSSProperties; below: boolean };

export default function PressDragMenu ({
  children, label, tooltip: hover, heading, getItems, items: suppliedItems, groups: listedGroups, groupsFromTrigger = false, groupNavigationLabel = "Menu sections", onOpen, onSelect, onAuxSelect, onActivate, triggerAppearance = "default", triggerClassName, triggerAttributes, align = "center", disabled = false,
  flushItems = false, maxHeight = 480,
}: {
  children: ReactNode;
  label: string;
  /** Trigger hover content: what the trigger does not show, or null when it shows its own text. */
  tooltip: ReactNode | null;
  /** Title shown above an ungrouped item list. */
  heading?: string;
  align?: "start" | "center" | "end";
  disabled?: boolean;
  /** Item content fills its row edge to edge, for rich previews that own their own padding. */
  flushItems?: boolean;
  maxHeight?: number;
  getItems?: () => readonly PressDragMenuItem[];
  items?: readonly PressDragMenuItem[];
  groups?: readonly PressDragMenuGroup[];
  /** Groups and their items are listed nearest-the-trigger first, so a menu opening upward lays them out bottom-up. */
  groupsFromTrigger?: boolean;
  groupNavigationLabel?: string;
  onOpen?: () => void;
  onSelect: (id: string, trigger: HTMLButtonElement) => void;
  /** A middle click on an item's row, or a touch hold; the menu stays open. */
  onAuxSelect?: (id: string) => void;
  onActivate?: (trigger: HTMLButtonElement) => void;
  triggerAppearance?: "default" | "plain";
  triggerClassName?: string;
  /** Data and pressed-state attributes for a trigger that also serves as a tab or toggle. */
  triggerAttributes?: { [attribute: `data-${string}`]: string } & { "aria-pressed"?: boolean };
}) {
  const owner = useOwnerDocument();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const hoveredGroup = useRef<string | null>(null);
  const pendingTouch = useRef<{ pointerId: number; x: number; y: number; intent: PressDragTouchIntent } | null>(null);
  const menuId = useId();
  const [menu, setMenu] = useState<{ interaction: PressDragMenuState; items: readonly PressDragMenuItem[] }>({
    interaction: { kind: "closed" }, items: [],
  });
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);
  const [foldedOpen, setFoldedOpen] = useState<ReadonlySet<string>>(() => new Set());
  const open = menu.interaction.kind !== "closed";
  /** Sections read away from the trigger, heading first: bottom-up in an upward menu, so their folded end is on top. */
  const bottomUp = !placement?.below;
  const groups = useMemo(() => !listedGroups || !groupsFromTrigger || !bottomUp ? listedGroups : [...listedGroups].reverse().map(group => ({
    ...group,
    items: [...group.items].reverse(),
    ...group.folded ? { folded: { ...group.folded, items: [...group.folded.items].reverse() } } : {},
  })), [listedGroups, groupsFromTrigger, bottomUp]);
  const groupItems = (group: PressDragMenuGroup, opened: ReadonlySet<string> = foldedOpen) => {
    const pickable = getPressDragGroupItems(group, group.bare || opened.has(group.id));
    if (!bottomUp || !group.folded?.items.length || pickable.length === group.items.length) return pickable;
    return [...pickable.slice(group.items.length), ...group.items];
  };
  /** Every open starts with folds closed. */
  const openingItems = () => groups?.flatMap(group => groupItems(group, new Set())) ?? suppliedItems ?? getItems?.() ?? [];
  const items = useMemo(() => groups?.flatMap(group => groupItems(group)) ?? suppliedItems ?? menu.items,
    [groups, suppliedItems, menu.items, foldedOpen, bottomUp]);
  useShiftWheelStep(trigger, () => {
    if (disabled || open || onActivate) return null;
    const pick = getPressDragMenuPick(groups?.map(group => group.items) ?? [suppliedItems ?? getItems?.() ?? []]);
    return pick && { ...pick, wrap: true };
  }, id => { if (trigger.current) onSelect(id, trigger.current); });
  const activeId = menu.interaction.kind === "closed" ? null : menu.interaction.activeId;
  const activeIndex = items.findIndex(item => item.id === activeId);

  useLayoutEffect(() => {
    if (menu.interaction.kind === "open" && placement?.style.visibility !== "hidden") popup.current?.focus({ preventScroll: true });
  }, [menu.interaction.kind, placement?.style.visibility]);

  function place (trigger: HTMLButtonElement, natural: { width: number; height: number }): MenuPlacement {
    const anchor = trigger.getBoundingClientRect();
    const viewport = viewportBounds(owner.window());
    const bounds = positionWorkbenchPopover(anchor, viewport, { ...natural, align, side: "auto" });
    return {
      style: {
        left: bounds.left, top: bounds.top, maxHeight: bounds.height,
        width: "max-content", maxWidth: Math.min(menuMaxWidth, viewport.width - 24),
      },
      below: bounds.top >= anchor.top + anchor.height,
    };
  }

  function releaseCapture () {
    if (menu.interaction.kind === "dragging" && trigger.current?.hasPointerCapture(menu.interaction.pointerId)) {
      trigger.current.releasePointerCapture(menu.interaction.pointerId);
    }
  }

  function dispatch (event: PressDragMenuEvent) {
    const result = transitionPressDragMenu(menu.interaction, event, onActivate ? "action" : "menu");
    setMenu(current => ({ ...current, interaction: result.state }));
    if (result.state.kind !== "dragging") releaseCapture();
    if (result.selectedId !== null && items.some(item => item.id === result.selectedId) && trigger.current) {
      if (event.kind !== "release") trigger.current.focus({ preventScroll: true });
      onSelect(result.selectedId, trigger.current);
    }
    if (result.activate && trigger.current) onActivate?.(trigger.current);
  }

  function begin (event: Extract<PressDragMenuEvent, { kind: "press" | "open" }>) {
    if (!trigger.current) return;
    // Blur before opening so its cancellation cannot close the new drag.
    // Pointer capture owns drag input; focus could inherit the editor's focus-visible state.
    if (event.kind === "press") trigger.current.blur();
    const items = openingItems();
    setFoldedOpen(new Set());
    // Render unplaced and hidden first; the layout effect measures natural size, then places it.
    setPlacement({ style: { left: 0, top: 0, width: "max-content", maxWidth: Math.min(menuMaxWidth, viewportBounds(owner.window()).width - 24), maxHeight, visibility: "hidden" }, below: false });
    setMenu({ interaction: transitionPressDragMenu(menu.interaction, event).state, items });
    hoveredGroup.current = null;
    if (event.kind === "open") trigger.current.focus({ preventScroll: true });
    onOpen?.();
  }

  function hit (x: number, y: number) {
    const target = owner.document().elementFromPoint(x, y);
    const row = target?.closest<HTMLElement>("[data-menu-row]");
    return row && popup.current?.contains(row) ? row.dataset.menuRow ?? null : null;
  }

  function scrollToGroup (id: string) {
    const scroll = popup.current;
    const section = [...(scroll?.querySelectorAll<HTMLElement>("[data-menu-section]") ?? [])]
      .find(candidate => candidate.dataset.menuSection === id);
    if (scroll && section) scroll.scrollTop += section.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
  }

  function hoverGroup (x: number, y: number) {
    const target = owner.document().elementFromPoint(x, y);
    const button = target?.closest<HTMLElement>("[data-menu-group]");
    const id = button && popup.current?.contains(button) ? button.dataset.menuGroup ?? null : null;
    if (id && id !== hoveredGroup.current) scrollToGroup(id);
    hoveredGroup.current = id;
  }

  function keyboard (event: ReactKeyboardEvent<HTMLElement>) {
    if (!["ArrowUp", "ArrowDown", "Home", "End", "Enter", " ", "Escape", "Tab"].includes(event.key)) return;
    if (event.key !== "Tab") event.preventDefault();
    if (!open && event.key !== "Escape" && event.key !== "Tab") {
      if (onActivate && (event.key === "Enter" || event.key === " ")) {
        if (trigger.current) onActivate(trigger.current);
        return;
      }
      const items = openingItems();
      begin({ kind: "open", activeId: event.key === "ArrowUp" || event.key === "End" ? items.at(-1)?.id ?? null : items[0]?.id ?? null });
      return;
    }
    const action = { kind: "key" as const, key: event.key, ids: items.map(item => item.id) };
    dispatch(action);
    if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Home" || event.key === "End") {
      const next = transitionPressDragMenu(menu.interaction, action).state;
      const index = next.kind === "closed" ? -1 : items.findIndex(item => item.id === next.activeId);
      popup.current?.querySelectorAll<HTMLElement>("[data-menu-row]")[index]?.scrollIntoView({ block: "nearest" });
    }
  }

  useLayoutEffect(() => {
    const element = popup.current;
    if (!open || !element) return;
    const unplaced = placement?.style.visibility === "hidden";
    let below = placement?.below ?? false;
    // Live catalogues can arrive after an initially empty menu, so supplied
    // items are re-placed from their natural size rather than the first box.
    if ((unplaced || suppliedItems || groups) && trigger.current) {
      const next = place(trigger.current, {
        width: element.getBoundingClientRect().width,
        height: Math.min(maxHeight, element.scrollHeight),
      });
      below = next.below;
      setPlacement(next);
    }
    if (!groups || unplaced) element.scrollTop = below ? 0 : element.scrollHeight;
    if (activeIndex >= 0) element.querySelectorAll<HTMLElement>("[data-menu-row]")[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, items, placement?.style.visibility]);

  useEffect(() => {
    if (!open) return;
    const cancel = () => {
      setMenu(current => ({ ...current, interaction: { kind: "closed" } }));
      releaseCapture();
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.current?.contains(event.target) && !trigger.current?.contains(event.target)) cancel();
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && popup.current?.contains(event.target)) return;
      cancel();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        trigger.current?.focus({ preventScroll: true });
      }
    };
    const page = owner.document();
    const view = owner.window();
    page.addEventListener("pointerdown", outside);
    page.addEventListener("keydown", key, true);
    view.addEventListener("blur", cancel);
    view.addEventListener("resize", cancel);
    view.addEventListener("scroll", scroll, true);
    view.visualViewport?.addEventListener("resize", cancel);
    view.visualViewport?.addEventListener("scroll", cancel);
    return () => {
      page.removeEventListener("pointerdown", outside);
      page.removeEventListener("keydown", key, true);
      view.removeEventListener("blur", cancel);
      view.removeEventListener("resize", cancel);
      view.removeEventListener("scroll", scroll, true);
      view.visualViewport?.removeEventListener("resize", cancel);
      view.visualViewport?.removeEventListener("scroll", cancel);
    };
  }, [open, menu.interaction, owner]);

  const rail = groups?.some(group => group.navigation !== undefined) ?? false;

  function row (item: PressDragMenuItem, folded = false) {
    const index = items.findIndex(candidate => candidate.id === item.id);
    return <WorkbenchMenuAction
      key={item.id}
      id={`${menuId}-${index}`}
      data-menu-row={item.id}
      role={item.checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={item.checked}
      tabIndex={-1}
      className={flushItems ? flushItemClassName : undefined}
      highlighted={activeId === item.id}
      onPointerDown={event => {
        if (event.pointerType !== "touch") event.preventDefault();
        // On touch, holding a row is its middle click.
        else if (onAuxSelect) contributeTouchPress(event.nativeEvent, { lift: null, menu: () => { onAuxSelect(item.id); return true; } });
      }}
      onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
      onPointerMove={event => { if (event.pointerType !== "touch" && menu.interaction.kind === "open") dispatch({ kind: "highlight", id: item.id }); }}
      onPointerLeave={event => { if (event.pointerType !== "touch" && menu.interaction.kind === "open" && activeId === item.id) dispatch({ kind: "highlight", id: null }); }}
      onClick={() => dispatch({ kind: "select", id: item.id })}
      onAuxClick={onAuxSelect ? event => {
        if (event.button !== 1) return;
        event.preventDefault();
        onAuxSelect(item.id);
      } : undefined}
    ><span className={`block w-full min-w-0 ${folded ? "text-[0.88em] italic opacity-65" : ""}`}>{item.content}</span></WorkbenchMenuAction>;
  }

  function toggleFolded (groupId: string) {
    setFoldedOpen(current => {
      const next = new Set(current);
      if (!next.delete(groupId)) next.add(groupId);
      return next;
    });
  }

  function foldedTail (group: PressDragMenuGroup, folded: NonNullable<PressDragMenuGroup["folded"]>) {
    // A headless section keeps its folded items grouped at its end, always shown, with no toggle.
    if (group.bare) return folded.items.map(item => row(item, true));
    const unfolded = foldedOpen.has(group.id);
    const rows = unfolded ? folded.items.map(item => row(item, true)) : null;
    const chevron = <ChevronIcon aria-hidden="true" className={`shrink-0 ${unfolded ? "rotate-180" : "-rotate-90"}`} size={14} />;
    return <>
      {bottomUp ? rows : null}
      <button
        type="button"
        tabIndex={-1}
        aria-expanded={unfolded}
        className={`
          enabled:cursor-pointer flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-xs text-fg/muted transition-colors
          duration-surface ease-surface hover:(bg-fg/6 text-text duration-surface-exit) motion-reduce:transition-none
        `}
        onPointerDown={event => event.preventDefault()}
        onClick={() => toggleFolded(group.id)}
      >
        {chevron}
        <span className="min-w-0 truncate">{folded.label}</span>
      </button>
      {bottomUp ? null : rows}
    </>;
  }

  return <>
    <button
      {...triggerAttributes}
      {...tooltip(open ? null : hover, { ref: trigger })}
      type="button"
      aria-label={label}
      aria-haspopup={open || !onActivate ? "menu" : "dialog"}
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      disabled={disabled}
      className={`
        enabled:cursor-pointer relative isolate inline-flex min-w-0 items-center touch-none select-none outline-none transition
        ${triggerAppearance === "default" ? `
          justify-center gap-2 rounded-lg bg-transparent px-2.5 py-2 hover:text-text
          before:pointer-events-none before:absolute before:inset-1 before:-z-10 before:rounded-lg before:transition-colors before:content-[''] enabled:hover:before:bg-fg/6
        ` : ""}
        ${triggerClassName ?? "text-fg/muted"}
        ${menu.interaction.kind === "dragging" ? "" : "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-soft"}
      `}
      onPointerDown={event => {
        if (event.button !== 0 || menu.interaction.kind === "dragging") return;
        // Pressing and dragging picks here, so a hold menu around the trigger never takes the same press.
        claimTouchPress(event.nativeEvent);
        if (pendingTouch.current) {
          pendingTouch.current = null;
          return;
        }
        if (event.pointerType === "touch" && getComputedStyle(event.currentTarget).touchAction !== "none") {
          pendingTouch.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, intent: "pending" };
          return;
        }
        event.preventDefault();
        begin({ kind: "press", pointerId: event.pointerId, x: event.clientX, y: event.clientY });
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const pending = pendingTouch.current;
        if (pending?.pointerId === event.pointerId) {
          if (pending.intent === "horizontal") return;
          pending.intent = getPressDragTouchIntent(pending.x, pending.y, event.clientX, event.clientY);
          if (pending.intent !== "vertical") return;
          pendingTouch.current = null;
          begin({ kind: "press", pointerId: event.pointerId, x: pending.x, y: pending.y });
          event.currentTarget.setPointerCapture(event.pointerId);
          return;
        }
        if (menu.interaction.kind !== "dragging") return;
        if (groups) hoverGroup(event.clientX, event.clientY);
        dispatch({ kind: "move", pointerId: event.pointerId, x: event.clientX, y: event.clientY, id: hit(event.clientX, event.clientY) });
      }}
      onPointerUp={event => {
        const pending = pendingTouch.current;
        if (pending?.pointerId === event.pointerId) {
          pendingTouch.current = null;
          const intent = pending.intent === "pending"
            ? getPressDragTouchIntent(pending.x, pending.y, event.clientX, event.clientY)
            : pending.intent;
          if (intent !== "pending") return;
          if (onActivate) onActivate(event.currentTarget);
          else begin({ kind: "open", activeId: null });
          return;
        }
        const box = event.currentTarget.getBoundingClientRect();
        dispatch({
          kind: "release", pointerId: event.pointerId, x: event.clientX, y: event.clientY, id: hit(event.clientX, event.clientY),
          onTrigger: event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom,
        });
      }}
      onPointerCancel={event => {
        if (pendingTouch.current?.pointerId === event.pointerId) {
          pendingTouch.current = null;
          return;
        }
        if (menu.interaction.kind === "dragging" && menu.interaction.pointerId === event.pointerId) dispatch({ kind: "cancel" });
      }}
      onLostPointerCapture={event => {
        // Functional update observes the completed release before the browser's capture-loss event.
        const pointerId = event.pointerId;
        setMenu(current => current.interaction.kind === "dragging" && current.interaction.pointerId === pointerId ? { ...current, interaction: { kind: "closed" } } : current);
      }}
      onContextMenu={event => {
        // When click is the trigger's own action, a mouse or pen secondary click is the menu's way in; touch long-press already press-drags.
        if (!onActivate || (event.nativeEvent as Partial<PointerEvent>).pointerType === "touch") return;
        event.preventDefault();
        begin({ kind: "open", activeId: null });
      }}
      onClick={event => {
        // Physical clicks already completed on pointerup; retain assistive click activation.
        if (event.detail !== 0) return;
        dispatch({ kind: "cancel" });
        if (onActivate) onActivate(event.currentTarget);
        else begin({ kind: "open", activeId: null });
      }}
      onBlur={event => {
        pendingTouch.current = null;
        if (!(event.relatedTarget instanceof Node) || !popup.current?.contains(event.relatedTarget)) dispatch({ kind: "cancel" });
      }}
      onKeyDown={keyboard}
    >{children}</button>
    {open ? createPortal(<WorkbenchMenuSurface
      ref={popup}
      id={menuId}
      tabIndex={-1}
      aria-label={label}
      aria-activedescendant={activeIndex >= 0 ? `${menuId}-${activeIndex}` : undefined}
      onKeyDown={keyboard}
      onBlur={event => {
        if (event.relatedTarget instanceof Node && (popup.current?.contains(event.relatedTarget) || trigger.current?.contains(event.relatedTarget))) return;
        dispatch({ kind: "cancel" });
      }}
      style={{ ...placement?.style, zIndex: 60 }}
      className={rail ? "scrollbar-hover-reveal grid min-h-0 grid-cols-[2.5rem_minmax(0,1fr)] items-start overflow-y-auto overscroll-contain outline-none" : `overflow-y-auto overscroll-contain outline-none ${flushItems ? "scrollbar-hover-reveal space-y-1" : groups ? "scrollbar-hover-reveal" : ""}`}
    >
      {groups ? <>
        {rail ? <div className="h-[calc(100%+var(--spacing)*4)] bg-fg/3 -ml-1 -my-2 col-1 row-1"></div> : null}
        {rail ? <nav aria-label={groupNavigationLabel} className={`col-1 row-1 scrollbar-hover-reveal sticky flex max-h-[min(30rem,calc(100vh-1.5rem))] flex-col items-center overflow-y-auto overscroll-contain ${placement?.below ? "top-0 self-start" : "bottom-0 self-end"}`}>
          {groups.filter(group => group.navigation !== undefined).map(group => <button
            key={group.id}
            type="button"
            data-menu-group={group.id}
            tabIndex={-1}
            aria-label={group.label}
            {...tooltip(group.label, { placement: "right" })}
            className="enabled:cursor-pointer flex size-9 shrink-0 items-center justify-center rounded-lg text-fg/muted hover:bg-fg/6 hover:text-text"
            onPointerDown={event => event.preventDefault()}
            onPointerMove={() => { if (menu.interaction.kind === "open") scrollToGroup(group.id); }}
            onClick={() => scrollToGroup(group.id)}
          >{group.navigation}</button>)}
        </nav> : null}
        <div className="min-w-0">
          {groups.map(group => {
            const sectionHeading = group.bare ? null : <DividerHeading className="px-3 py-2" leading={typeof group.open === "boolean" ? <ChevronIcon
              aria-hidden="true"
              className={`shrink-0 ${group.open ? "rotate-180" : "-rotate-90"}`}
              size={16}
            /> : null}>{group.label}</DividerHeading>;
            const shown = group.open === false ? [] : group.items;
            const tail = group.open !== false && group.folded?.items.length ? foldedTail(group, group.folded) : null;
            return <section key={group.id} data-menu-section={group.id} role="group" aria-label={group.label} className="pb-2 last:-mb-2">
              {bottomUp ? null : sectionHeading}
              {bottomUp ? tail : null}
              {group.open === false ? null : shown.length ? shown.map(item => row(item))
                : !group.folded?.items.length && group.empty ? <p className="m-0 px-3 py-2 text-xs text-fg/muted">{group.empty}</p> : null}
              {bottomUp ? null : tail}
              {bottomUp ? sectionHeading : null}
            </section>;
          })}
        </div>
      </> : <>{heading ? <p className="m-0 px-3 py-2 text-xs font-semibold text-fg/muted">{heading}</p> : null}
      {items.map(item => row(item))}</>}
    </WorkbenchMenuSurface>, owner.document().body) : null}
  </>;
}
