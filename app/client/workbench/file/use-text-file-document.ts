/*
 * Exports:
 * - default useTextFileDocument: one text file controller over a port while it is mounted: loads it, refreshes it while
 *   clean when the window comes back, and its state.
 */
"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import TextFileDocumentController, { type TextFileDocumentPort, type TextFileDocumentState } from "./TextFileDocumentController";

const LOADING_STATE: TextFileDocumentState = {
  status: "loading", content: "", baseline: "", dirty: false, saving: false, conflict: null, error: "", canUndo: false,
  canRedo: false, isNew: false,
};
const noSubscription = () => () => undefined;
const loadingSnapshot = () => LOADING_STATE;

export default function useTextFileDocument(port: TextFileDocumentPort | null) {
  const [controller, setController] = useState<TextFileDocumentController | null>(null);
  useEffect(() => {
    if (!port) return;
    const next = new TextFileDocumentController(port);
    setController(next);
    void next.load();
    const refresh = () => { if (window.document.visibilityState === "visible") void next.refreshIfClean(); };
    window.addEventListener("focus", refresh);
    window.document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.document.removeEventListener("visibilitychange", refresh);
      next.dispose();
      setController(current => current === next ? null : current);
    };
  }, [port]);
  const state = useSyncExternalStore(controller?.subscribe ?? noSubscription, controller?.getSnapshot ?? loadingSnapshot,
    controller?.getSnapshot ?? loadingSnapshot);
  return { controller, state };
}
