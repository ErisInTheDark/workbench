/*
 * Exports:
 * - DISCLOSURE_EASING_ATTRIBUTE: set on an animated disclosure's `details` while its content eases open or shut.
 * - default Disclosure: render a styled details/summary disclosure, optionally easing open and shut (reporting when closed
 *   content stops showing; measuring its content where browsers cannot ease heights to `auto`), with controlled or uncontrolled open state and a leading or trailing chevron;
 *   uncontrolled open state syncs to a control-state store (a vis page) by `stateId` or a plain-text summary.
 * - DisclosureStaticRow: disclosure-aligned static row or optional accessible action with a supplied marker.
 */
"use client";

import {
  useEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject,
} from "react";

import { disclosureMotionClassName } from "../../tailwind/enter-motion-classes";
import ChevronIcon from "../workbench/ChevronIcon";
import { useControlState } from "./control-state";
import { useThreadWindowPin } from "../workbench/thread-view/ThreadMeasuredContent";

export const DISCLOSURE_EASING_ATTRIBUTE = "data-disclosure-easing";

/** The content ease's longest duration plus delay; browsers expose no events or animations for `::details-content`. */
function contentEaseMs(details: HTMLDetailsElement) {
  const style = getComputedStyle(details, "::details-content");
  const seconds = (value: string) => value.split(",").map(part => Number.parseFloat(part) * (part.trim().endsWith("ms") ? 0.001 : 1) || 0);
  const delays = seconds(style.transitionDelay);
  return Math.max(0, ...seconds(style.transitionDuration).map((duration, index) => duration + (delays[index] ?? 0))) * 1_000;
}

/** Whether heights ease to `auto`; Safari cannot, so its animated disclosures ease to their content's measured height. */
const EASES_TO_AUTO = typeof CSS === "undefined" || CSS.supports("interpolate-size", "allow-keywords");

const OPEN_HEIGHT = "--disclosure-content-height";

/**
 * Where heights cannot ease to `auto`, keeps an animated disclosure's open height at its content's last measured
 * height, so it eases shut from there and open to it. Closed content is skipped and measures nothing, so the height
 * stays put while closed. A disclosure mounted open takes its height without easing; one mounted closed has none until
 * it first opens.
 */
function useMeasuredOpenHeight (
  details: RefObject<HTMLDetailsElement | null>,
  content: RefObject<HTMLDivElement | null>,
  animated: boolean,
  contentShown: boolean,
) {
  const enabled = animated && !EASES_TO_AUTO;
  useEffect(() => {
    if (enabled && details.current && !details.current.open) details.current.style.setProperty(OPEN_HEIGHT, "0px");
  }, [details, enabled]);
  useEffect(() => {
    const element = content.current;
    if (!enabled || !contentShown || !element) return;
    const observer = new ResizeObserver(() => {
      const target = details.current;
      const style = getComputedStyle(element);
      const height = element.getBoundingClientRect().height
        + (Number.parseFloat(style.marginTop) || 0) + (Number.parseFloat(style.marginBottom) || 0);
      if (!target || height <= 0) return;
      const value = `${height}px`;
      if (!target.open || target.style.getPropertyValue(OPEN_HEIGHT) !== "0px") {
        target.style.setProperty(OPEN_HEIGHT, value);
        return;
      }
      // First opening: a change in the frame that lays its content out skips the ease, so it stays closed for that
      // frame and eases open from the next.
      requestAnimationFrame(() => target.style.setProperty(OPEN_HEIGHT, value));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [content, contentShown, details, enabled]);
}

function joinClasses (...values: Array<string | undefined>) {
  return values.filter(Boolean).join(" ");
}

type DisclosureProps = Omit<ComponentPropsWithoutRef<"details">, "children"> & {
  /** Ease the content open and shut. */
  animated?: boolean;
  chevronClassName?: string;
  /** `end` puts the chevron after the summary, pointing left while closed. */
  chevronSide?: "start" | "end";
  hideChevron?: boolean;
  children?: ReactNode;
  compactSummary?: boolean;
  contentClassName?: string;
  defaultOpen?: boolean;
  initialOpen?: boolean;
  leading?: ReactNode;
  leadingClassName?: string;
  leadingLabel?: string;
  /** Closed content stopped showing: an animated close finished easing shut, or any other close happened. */
  onContentHidden?: () => void;
  renderContent?: () => ReactNode;
  keepMounted?: boolean;
  /** Under a control-state store (a vis page), syncs the open state by this id; a plain-text summary is the default id. */
  stateId?: string;
  summary: ReactNode;
  summaryClassName?: string;
  summaryContentClassName?: string;
};

function isSummaryActionTarget(target: EventTarget | null) {
  return target instanceof Element
    && Boolean(target.closest("a, button, input, label, select, textarea, [data-thread-summary-action='true']"));
}

function shouldPreventSummaryActionDefault(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest("input, label, select, textarea")) {
    return false;
  }
  return Boolean(target.closest("button, [data-thread-summary-action='true']"));
}

export default function Disclosure ({
  animated = false,
  chevronClassName,
  chevronSide = "start",
  hideChevron = false,
  children,
  className,
  compactSummary = false,
  keepMounted = false,
  contentClassName,
  defaultOpen,
  initialOpen = false,
  leading,
  leadingClassName,
  leadingLabel,
  onContentHidden,
  onToggle,
  open,
  renderContent,
  stateId,
  summary,
  summaryClassName,
  summaryContentClassName,
  ...props
}: DisclosureProps) {
  const isControlled = typeof open === "boolean";
  const defaultIsOpen = Boolean(defaultOpen ?? initialOpen);
  const [hasUserToggled, setHasUserToggled] = useState(false);
  const [uncontrolledOpen, setUncontrolledOpen, isSynced] = useControlState(
    isControlled ? undefined : stateId ?? (typeof summary === "string" ? summary : undefined),
    Boolean(open ?? defaultIsOpen),
  );
  const isOpen = isControlled ? Boolean(open) : uncontrolledOpen;
  const [hasMountedContent, setHasMountedContent] = useState(isOpen);
  // Content mounts in the render that opens it, so an easing open measures the real content from its first frame.
  const showContent = keepMounted || hasMountedContent || isOpen;
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useMeasuredOpenHeight(detailsRef, contentRef, animated, showContent);
  const easeEnd = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contentHidden = useRef(onContentHidden);
  contentHidden.current = onContentHidden;
  useEffect(() => () => { if (easeEnd.current) clearTimeout(easeEnd.current); }, []);
  /**
   * Mark the content easing for as long as its transition runs, so list motion leaves the rows inside to it; a close
   * reports hidden content once that ease ends. A toggle mid-ease restarts the wait.
   */
  function eased (details: HTMLDetailsElement) {
    if (easeEnd.current) clearTimeout(easeEnd.current);
    const settle = () => {
      details.removeAttribute(DISCLOSURE_EASING_ATTRIBUTE);
      if (!details.open) contentHidden.current?.();
    };
    const ms = animated ? contentEaseMs(details) : 0;
    if (!ms) return settle();
    details.setAttribute(DISCLOSURE_EASING_ATTRIBUTE, "");
    easeEnd.current = setTimeout(settle, ms);
  }
  // Only user-changed disclosures pin their windowed ancestors. Untouched controlled/default state remounts identically.
  const windowPin = useThreadWindowPin();
  useEffect(() => {
    if (!hasUserToggled) return;
    windowPin.pin();
    return () => windowPin.unpin();
  }, [hasUserToggled, windowPin]);

  function markUserToggleIntent () {
    setHasUserToggled(true);
  }

  function handleSummaryKeyDown (event: KeyboardEvent<HTMLElement>) {
    if (isSummaryActionTarget(event.target)) {
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      markUserToggleIntent();
    }
  }

  function handleSummaryClick (event: MouseEvent<HTMLElement>) {
    if (isSummaryActionTarget(event.target)) {
      if (
        shouldPreventSummaryActionDefault(event.target)
        &&
        event.button === 0
        && !event.metaKey
        && !event.ctrlKey
        && !event.shiftKey
        && !event.altKey
      ) {
        event.preventDefault();
      }
      return;
    }

    markUserToggleIntent();
  }

  useEffect(() => {
    if (isControlled) {
      setUncontrolledOpen(Boolean(open));
      return;
    }

    // A synced disclosure's state is the user's, never reset to a default.
    if (!hasUserToggled && !isSynced) {
      setUncontrolledOpen(defaultIsOpen);
    }
  }, [defaultIsOpen, hasUserToggled, isControlled, isSynced, open, setUncontrolledOpen]);

  useEffect(() => {
    if (isOpen) {
      setHasMountedContent(true);
    }
  }, [isOpen]);

  return (
    <details
      className={joinClasses(
        "min-w-0 max-w-full [&>summary::-webkit-details-marker]:hidden",
        animated ? disclosureMotionClassName : undefined,
        className,
      )}
      open={isOpen}
      ref={detailsRef}
      onToggle={(event) => {
        if (!isControlled) {
          setUncontrolledOpen(event.currentTarget.open);
        }
        onToggle?.(event);
        eased(event.currentTarget);
      }}
      {...props}
    >
      <summary
        className={joinClasses(
          "flex min-w-0 items-center cursor-pointer list-none text-fg/muted transition-colors hover:text-text focus-visible:text-text focus-visible:outline-none",
          compactSummary ? "gap-1" : "max-w-full gap-2",
          summaryClassName,
        )}
        onClick={handleSummaryClick}
        onKeyDown={handleSummaryKeyDown}
      >
        {!hideChevron && chevronSide === "start" ? <ChevronIcon
          className={joinClasses(
            "transform-[rotate(-90deg)] [details[open]>summary_&]:transform-[rotate(0deg)] transition-transform",
            chevronClassName,
          )}
          size={18}
        /> : null}
        {leading ? (
          <span
            className={joinClasses("flex size-[1.1rem] shrink-0 items-center justify-center", leadingClassName)}
            aria-hidden={leadingLabel ? undefined : "true"}
            aria-label={leadingLabel}
            role={leadingLabel ? "img" : undefined}
          >
            {leading}
          </span>
        ) : null}
        <div className={joinClasses("min-w-0 flex-1", summaryContentClassName)}>{summary}</div>
        {!hideChevron && chevronSide === "end" ? <ChevronIcon
          className={joinClasses(
            "transform-[rotate(90deg)] [details[open]>summary_&]:transform-[rotate(0deg)] transition-transform",
            chevronClassName,
          )}
          size={18}
        /> : null}
      </summary>
      {showContent ? (
        <div className={joinClasses("min-w-0 max-w-full", contentClassName)} ref={contentRef}>{renderContent ? renderContent() : children}</div>
      ) : null}
    </details>
  );
}

export function DisclosureStaticRow ({
  className,
  marker,
  markerClassName,
  markerLabel,
  onClick,
  summary,
  summaryClassName,
}: {
  className?: string;
  marker?: ReactNode;
  markerClassName?: string;
  markerLabel?: string;
  onClick?: () => void;
  summary: ReactNode;
  summaryClassName?: string;
}) {
  const Row = onClick ? "button" : "div";
  return (
    <div className={joinClasses("min-w-0 max-w-full py-2", className)}>
      <Row
        type={onClick ? "button" : undefined}
        onClick={onClick}
        className={joinClasses(
          "flex min-w-0 max-w-full items-center gap-2 text-fg/muted",
          onClick ? "group/worked w-full cursor-pointer text-left transition-colors hover:text-text focus-visible:text-text focus-visible:outline-none" : undefined,
          summaryClassName,
        )}
      >
        <span
          className={joinClasses("flex size-[1.1rem] shrink-0 items-center justify-center", markerClassName)}
          aria-hidden={markerLabel ? undefined : "true"}
          aria-label={markerLabel}
          role={markerLabel ? "img" : undefined}
        >
          {marker ?? (
            <span
              className="size-[0.3rem] rounded-full bg-current opacity-45"
            />
          )}
        </span>
        <div className="min-w-0 flex-1">{summary}</div>
      </Row>
    </div>
  );
}
