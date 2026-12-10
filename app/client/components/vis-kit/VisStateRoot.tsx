/*
 * Exports:
 * - default VisStateRoot: the root a vis build mounts every page under, so id'd controls and `useVisState` read and
 *   write the frame's synced `wb.state` (seen through a grade's probe values), `data-tooltip` hover text shows as in the
 *   app, and an agent's check can ask the page to grade itself.
 */
import { useEffect, useMemo, type ReactNode } from "react";
import { ControlStateContext } from "../ui/control-state";
import DelegatedTooltips from "../ui/DelegatedTooltips";
import { isAgentCheck } from "./vis-bridge";
import { gradeVisPage, visGradeStore } from "./vis-grade";

export default function VisStateRoot({ children }: { children: ReactNode }) {
  const synced = window.wb?.state ?? null;
  const store = useMemo(() => synced ? visGradeStore(synced) : null, [synced]);
  useEffect(() => {
    const bridge = window.wb;
    // A daemon from before grades injects a bridge without the hook.
    if (!bridge || typeof bridge.grader !== "function" || !store || !isAgentCheck()) return;
    bridge.grader(() => gradeVisPage(store));
    return () => bridge.grader(null);
  }, [store]);
  return <ControlStateContext.Provider value={store}>
    {children}
    <DelegatedTooltips />
  </ControlStateContext.Provider>;
}
