/*
 * Exports:
 * - default ShimmerText: content whose words a bright band sweeps across while work is live, moved on the compositor,
 *   kept aligned as the words resize, and kept from Firefox building its layers wrong.
 */
import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type CSSProperties } from "react";

/**
 * One copy of the words per gradient colour, each seen through a mask that slides with it. The masks sum to one
 * everywhere and the copies add up (plus-lighter), so each glyph pixel gets exactly the gradient's colour at that spot:
 * muted to 34%, accent at 42%, near-text at 50%, accent at 58%, muted from 66%.
 */
const BAND_LAYERS: readonly CSSProperties[] = [
  {
    maskImage: "linear-gradient(90deg, #000 34%, transparent 42%, transparent 58%, #000 66%)",
    WebkitTextFillColor: "var(--shimmer-muted)",
  },
  {
    maskImage: "linear-gradient(90deg, transparent 34%, #000 42%, transparent 50%, #000 58%, transparent 66%)",
    WebkitTextFillColor: "var(--accent)",
  },
  {
    maskImage: "linear-gradient(90deg, transparent 42%, #000 50%, transparent 58%)",
    WebkitTextFillColor: "color-mix(in srgb, var(--text) 86%, var(--accent) 14%)",
  },
];

/**
 * Bands and copies travel one shared whole-pixel distance, so their opposite moves cancel exactly; WebKit keeps a running
 * animation's distance from when it started, so each resize sets the new one and restarts the sweep where it was.
 */
function fitShimmer(root: HTMLElement) {
  root.style.setProperty("--shimmer-travel", `${2 * root.offsetWidth}px`);
  for (const animation of root.getAnimations({ subtree: true })) {
    if (!(animation instanceof CSSAnimation) || !animation.animationName.startsWith("shimmer-text-")) continue;
    const time = animation.currentTime;
    animation.cancel();
    animation.play();
    animation.currentTime = time;
  }
}

/**
 * A background clipped to text would sweep the same band, but only by repainting the page every frame. Here the content
 * lays out invisibly and its copies paint it: each band slides one way while its copy slides back, so the words hold
 * still and only transforms animate.
 * `copyClassName` repeats the content's own layout (truncation, flex) on the copies, so they line up with it.
 */
export default function ShimmerText({ children, className = "", copyClassName = "", shimmering = true, ...props }: ComponentPropsWithoutRef<"span"> & {
  copyClassName?: string;
  shimmering?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    const clip = root?.querySelector<HTMLElement>(".shimmer-text-clip");
    if (!shimmering || !root || !clip) return;
    // The clip stays armed (masked, see loading-utilities.css) until a painted frame shows the sweep running.
    let frame = 0;
    const settle = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          const band = clip.firstElementChild;
          if (band?.getAnimations().some((animation) => animation.playState === "running")) clip.dataset.settled = "";
        });
      });
    };
    const onStart = (event: AnimationEvent) => {
      if (event.animationName === "shimmer-text-band") settle();
    };
    const onCancel = (event: AnimationEvent) => {
      if (event.animationName !== "shimmer-text-band") return;
      delete clip.dataset.settled;
      settle();
    };
    root.addEventListener("animationstart", onStart);
    root.addEventListener("animationcancel", onCancel);
    const observer = new ResizeObserver(() => fitShimmer(root));
    observer.observe(root);
    return () => {
      observer.disconnect();
      root.removeEventListener("animationstart", onStart);
      root.removeEventListener("animationcancel", onCancel);
      cancelAnimationFrame(frame);
    };
  }, [shimmering]);
  if (!shimmering) return <span {...props} className={className}>{children}</span>;
  return <span {...props} className={`shimmer-text ${className}`} ref={ref}>
    {children}
    <span aria-hidden="true" className="shimmer-text-clip" inert>
      {BAND_LAYERS.map((style, index) => (
        <span className="shimmer-text-band" key={index} style={style}>
          <span className={`shimmer-text-copy ${copyClassName}`}>{children}</span>
        </span>
      ))}
    </span>
  </span>;
}
