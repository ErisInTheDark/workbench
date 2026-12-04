/*
 * Exports:
 * - claimOverlapTone: the classes that colour a claim overlap with active threads, wherever it shows. Pink, so amber
 *   stays the colour of things waiting on the user's answer.
 */

export const claimOverlapTone = {
  /** Icon and text. */
  text: "text-fuchsia-600 dark:text-fuchsia-300",
  /** A framed card's border. */
  border: "border-fuchsia-500/35",
  /** A flat tint behind a card or panel section. */
  tint: "bg-fuchsia-500/6",
  /** An edge-to-edge notice's fading tint. */
  notice: "bg-[linear-gradient(to_right,color-mix(in_srgb,var(--color-fuchsia-500)_11%,transparent),transparent_88%)]",
  /** A tooltip surface holding the overlap. */
  tooltipSurface: "!border-fuchsia-500/55 !bg-[color-mix(in_srgb,var(--color-fuchsia-500)_12%,var(--app-bg-solid))]",
} as const;
