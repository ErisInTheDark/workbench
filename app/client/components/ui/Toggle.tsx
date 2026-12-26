/*
 * Exports:
 * - default Toggle: one on/off option, its border kept drawn while on so its state reads at a glance. Drawn as the editor
 *   toolbars' own icon button with an optional corner badge, or as a worded button (the Display button's shape) with
 *   optional trailing content.
 * - Toggle.Group: several toggles side by side, spaced like a toolbar's buttons.
 * - TOGGLE_PRESSED_CLASS: that kept border, for icon buttons that toggle through their own handlers (editor commands).
 * - TOGGLE_WORD_CLASS: the worded button's shape, shared with the Display menu's button.
 */
"use client";

import type { ComponentType, ReactNode } from "react";
import IconButton from "./IconButton";
import { tooltip as tooltipAttributes } from "./tooltip-attributes";

type ToggleIcon = ComponentType<{ size?: 16 }>;

export const TOGGLE_PRESSED_CLASS = "aria-pressed:border-[color-mix(in_srgb,var(--text)_28%,transparent)]!";

export const TOGGLE_WORD_CLASS = `
  relative inline-flex h-8 shrink-0 items-center gap-0.5 justify-center rounded-lg border border-transparent px-1.5 text-fg/muted
  enabled:hover:(bg-fg/6 text-text) ${TOGGLE_PRESSED_CLASS} aria-pressed:text-text disabled:opacity-50
`;

type ToggleProps = {
  disabled?: boolean;
  label: string;
  onChange: (pressed: boolean) => void;
  pressed: boolean;
  /** False when the button already reads as its label. */
  tooltip?: ReactNode | false;
} & (
  | {
    /** Drawn in the button's corner, such as how many changes it shows. */
    badge?: ReactNode;
    icon: ToggleIcon;
  }
  | {
    /** Its label in words; `trailing` follows on the label's baseline, such as line counts. */
    display: "word";
    trailing?: ReactNode;
  }
);

function Toggle(props: ToggleProps) {
  const { disabled = false, label, onChange, pressed, tooltip } = props;
  if ("display" in props) {
    return (
      <button type="button" aria-pressed={pressed} disabled={disabled} onClick={() => onChange(!pressed)}
        {...(tooltip === false ? {} : tooltipAttributes(tooltip ?? label))} className={TOGGLE_WORD_CLASS}>
        <span className="inline-flex items-baseline px-0.5 text-[0.8rem] font-medium">{label}{props.trailing}</span>
      </button>
    );
  }
  const { badge, icon: Icon } = props;
  return <IconButton label={label} tooltip={tooltip === false ? undefined : tooltip ?? label} size="small" display="hover-border" disabled={disabled}
    aria-pressed={pressed} onClick={() => onChange(!pressed)}
    className={`relative ${TOGGLE_PRESSED_CLASS}`}><Icon size={16} />{badge}</IconButton>;
}

Toggle.Group = function ToggleGroup({ children, label }: { children: ReactNode; label: string }) {
  return <span role="group" aria-label={label} className="inline-flex items-center gap-0.5">{children}</span>;
};

export default Toggle;
