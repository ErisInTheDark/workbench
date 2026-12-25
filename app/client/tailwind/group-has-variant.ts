/*
 * Exports:
 * - default groupHasVariant: Tailwind plugin replacing `group-has-*` with a selector Chrome can restyle incrementally.
 */
import plugin from "tailwindcss/plugin";

/** Named `group-has-<name>` values; arbitrary `group-has-[…]` values work as well. */
const PSEUDO_CLASSES = ["active", "checked", "disabled", "focus", "focus-visible", "focus-within", "hover", "invalid"] as const;

/**
 * Stock `group-has-*` emits `&:is(:where(.group):has(…) *)`. Chrome cannot scope `:has()` nested that way, so every DOM
 * insert or removal anywhere restyles the whole page (~25ms on a busy thread). The same match, at the same specificity,
 * written as a plain descendant selector stays incremental.
 */
// dxlint-ignore es-unbound-method -- tailwind plugin API
export default plugin(({ matchVariant }) => {
  matchVariant("group-has", (value, { modifier }) => `:where(.group${modifier ? `\\/${modifier}` : ""}):has(${value}) &`, {
    values: Object.fromEntries(PSEUDO_CLASSES.map(name => [name, `:${name}`])),
  });
});
