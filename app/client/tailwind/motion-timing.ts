/*
 * Exports:
 * - surfaceMotionTiming: the theme's surface motion (`--transition-duration-surface`, `--ease-surface`) for Web Animations.
 * - prefersReducedMotion: whether the viewer asked for reduced motion.
 */

/** Read when an animation starts, so Web Animations keep the rhythm the theme gives CSS transitions. */
export function surfaceMotionTiming(): KeyframeAnimationOptions {
  const style = getComputedStyle(document.documentElement);
  const declared = style.getPropertyValue("--transition-duration-surface").trim();
  // Computed custom properties may come back in seconds (".22s") or milliseconds.
  const duration = Number.parseFloat(declared) * (declared.endsWith("ms") ? 1 : 1_000);
  return {
    duration: Number.isFinite(duration) ? duration : 220,
    easing: style.getPropertyValue("--ease-surface").trim() || "ease-out",
  };
}

export function prefersReducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}
