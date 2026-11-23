/*
 * Exports:
 * - DaemonCheckBusy: what a daemon-backed settings row is waiting on.
 * - default useDaemonCheck: read one daemon-owned status on mount and on recheck, and run actions that answer with a fresh status;
 *   each read or action fences older replies out, including replies that land after the row unmounts.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type DaemonCheckBusy = "checking" | "acting" | null;

interface ActOptions<T> {
  /** Shown while the action runs. */
  optimistic?: T;
  /** `recheck` rereads instead of reporting a failure, for daemon-owned work a dropped reply does not stop. */
  onFailure?: "error" | "recheck";
}

function message(failure: unknown, fallback: string) {
  return (failure instanceof Error ? failure.message : fallback).slice(0, 500);
}

/** `read` must keep its identity across renders; its result replaces the status. */
export default function useDaemonCheck<T>(read: () => Promise<T>, failureMessage: string) {
  const [value, setValue] = useState<T | null>(null);
  const [busy, setBusy] = useState<DaemonCheckBusy>("checking");
  const [error, setError] = useState("");
  const generation = useRef(0);

  const begin = useCallback((kind: Exclude<DaemonCheckBusy, null>) => {
    const current = ++generation.current;
    setBusy(kind);
    setError("");
    return () => current === generation.current;
  }, []);

  const check = useCallback(() => {
    const isCurrent = begin("checking");
    void read().then(next => {
      if (isCurrent()) setValue(next);
    }).catch((failure: unknown) => {
      if (isCurrent()) setError(message(failure, failureMessage));
    }).finally(() => {
      if (isCurrent()) setBusy(null);
    });
  }, [begin, failureMessage, read]);

  const act = useCallback((request: () => Promise<T>, { optimistic, onFailure = "error" }: ActOptions<T> = {}) => {
    const isCurrent = begin("acting");
    if (optimistic !== undefined) setValue(optimistic);
    void request().then(next => {
      if (isCurrent()) setValue(next);
    }).catch((failure: unknown) => {
      if (!isCurrent()) return;
      if (onFailure === "recheck") check();
      else setError(message(failure, failureMessage));
    }).finally(() => {
      if (isCurrent()) setBusy(null);
    });
  }, [begin, check, failureMessage]);

  useEffect(() => {
    check();
    return () => { generation.current++; };
  }, [check]);

  return { value, busy, checking: busy === "checking", error, check, act };
}
