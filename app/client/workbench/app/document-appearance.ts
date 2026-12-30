/*
 * Exports:
 * - DocumentAppearance: the theme and font a page paints in.
 * - useAppliedAppearance: own the page's theme and font attributes while mounted, putting back the previous ones after.
 * - useDocumentAppearance: the theme and font the page is painting in, read from the root element, so it follows
 *   whichever surface applies them (the app, a thread page, the render lab's palette picker).
 */
import { useLayoutEffect, useSyncExternalStore } from "react";
import {
  WORKBENCH_FONTS, WORKBENCH_THEMES, type WorkbenchFont, type WorkbenchTheme,
} from "workbench-shared/workbench/settings/workbench-setting-definitions";

export type DocumentAppearance = { font: WorkbenchFont; theme: WorkbenchTheme };

const THEME_ATTRIBUTE = "data-workbench-theme";
/** Absent while the theme's own font applies (font "theme"); theme.css reads it. */
const FONT_ATTRIBUTE = "data-workbench-font";

function writeAttribute(name: string, value: string | null) {
  if (value === null) document.documentElement.removeAttribute(name);
  else document.documentElement.setAttribute(name, value);
}

export function useAppliedAppearance({ font, theme }: DocumentAppearance) {
  // Layout effect: the page repaints in the new theme in the same frame as the content that asked for it.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previousTheme = root.getAttribute(THEME_ATTRIBUTE);
    const previousFont = root.getAttribute(FONT_ATTRIBUTE);
    writeAttribute(THEME_ATTRIBUTE, theme);
    writeAttribute(FONT_ATTRIBUTE, font === "theme" ? null : font);
    return () => {
      writeAttribute(THEME_ATTRIBUTE, previousTheme);
      writeAttribute(FONT_ATTRIBUTE, previousFont);
    };
  }, [font, theme]);
}

function readTheme(): WorkbenchTheme {
  const value = document.documentElement.getAttribute(THEME_ATTRIBUTE);
  return WORKBENCH_THEMES.find(theme => theme === value) ?? "default";
}

function readFont(): WorkbenchFont {
  const value = document.documentElement.getAttribute(FONT_ATTRIBUTE);
  return WORKBENCH_FONTS.find(font => font === value) ?? "theme";
}

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: [THEME_ATTRIBUTE, FONT_ATTRIBUTE] });
  return () => observer.disconnect();
}

export function useDocumentAppearance(): DocumentAppearance {
  const theme = useSyncExternalStore(subscribe, readTheme, (): WorkbenchTheme => "default");
  const font = useSyncExternalStore(subscribe, readFont, (): WorkbenchFont => "theme");
  return { font, theme };
}
