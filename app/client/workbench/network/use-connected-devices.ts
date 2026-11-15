/*
 * Exports:
 * - useConnectedDevices: the daemons this tab's app is connected to right now, with their hostnames; disconnected ones
 *   stay out of lists, pickers and menus.
 */
import { useMemo, useSyncExternalStore } from "react";
import { DaemonIdSchema, type DaemonId } from "workbench-shared/workbench/identity";
import { useWorkbenchClientController } from "../../components/workbench/workbench-client-context";

const NO_SUBSCRIPTION = () => () => undefined;

export function useConnectedDevices(): readonly { daemonId: DaemonId; hostname: string }[] {
  const facts = useWorkbenchClientController().mounted?.projectFacts ?? null;
  const sources = useSyncExternalStore(facts?.subscribe ?? NO_SUBSCRIPTION,
    () => facts?.getData()?.sources ?? null, () => facts?.getData()?.sources ?? null);
  return useMemo(() => (sources ?? []).filter(source => source.connection === "current")
    .map(source => ({ daemonId: DaemonIdSchema.parse(source.daemonId), hostname: source.hostname })), [sources]);
}
