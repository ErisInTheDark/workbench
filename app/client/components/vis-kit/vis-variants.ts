/*
 * Exports:
 * - useVisVariant: a real component's picked design for an exploration id, or its default outside a mockup. A vis
 *   `Question` with the same id is what the user picks with. Prune an exploration's losing designs and this call once
 *   the user picks.
 */
"use client";

import { useControlState } from "../ui/control-state";

/** The pick is the synced control under `id`; the app provides no control store, so it always gets the first design. */
export function useVisVariant<Variant extends string>(id: string, variants: readonly [Variant, ...Variant[]]): Variant {
  const [picked] = useControlState<string>(id, variants[0]);
  return variants.find(variant => variant === picked) ?? variants[0];
}
