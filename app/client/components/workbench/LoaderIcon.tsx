/* Exports:
 * - default LoaderIcon: continuously spinning loader with non-repeating random motions.
 */
"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import LoaderAnimationController from "./LoaderAnimationController";
import { STROKE_PIXELS, type IconProps } from "./SvgIcon";

const spokes = ["M12 2v4", "m16.2 7.8 2.9-2.9", "M18 12h4", "m16.2 16.2 2.9 2.9", "M12 18v4", "m4.9 19.1 2.9-2.9", "M2 12h4", "m4.9 4.9 2.9 2.9"];
/** Each spoke's midpoint, in drawing units, about which it spins on its own. */
const midpoints: ReadonlyArray<readonly [number, number]> = [[12, 4], [17.65, 6.35], [20, 12], [17.65, 17.65], [12, 20], [6.35, 17.65], [4, 12], [6.35, 6.35]];
const DRAWING_UNITS = 24;
/** Clearance around the drawing, in drawing units, for spokes bouncing past its edge. */
const VIEWPORT_PADDING = 2;
const layerClassName = "absolute inset-0";

function Spoke({ path, strokeWidth }: { path: string; strokeWidth: number }) {
  return <svg
    className="absolute inset-0 size-full overflow-visible"
    fill="none"
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth={strokeWidth}
    viewBox={`0 0 ${DRAWING_UNITS} ${DRAWING_UNITS}`}
  >
    <path d={path} />
  </svg>;
}

/**
 * Every moving layer is an HTML box the size of the drawing, so its transform and opacity animations run on the
 * compositor; the same motions on SVG groups would restyle, lay out and paint the page every frame.
 */
export default function LoaderIcon({ className = "", size = 16 }: Pick<IconProps, "className" | "size">) {
  const group = useRef<HTMLSpanElement>(null);
  const brake = useRef<HTMLSpanElement>(null);
  const jitter = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = group.current;
    const brakeElement = brake.current;
    const jitterElement = jitter.current;
    if (!element || !brakeElement || !jitterElement) return;
    // Per spoke: turn > shift > self-spin; the ninth turn is the traveller.
    const turns = [...jitterElement.children];
    const shift = (index: number) => turns[index]!.firstElementChild!;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let controller: LoaderAnimationController | null = null;
    const update = () => {
      controller?.dispose();
      controller = null;
      if (reducedMotion.matches) return;
      controller = new LoaderAnimationController((target, frames, options) => {
        const node = target === "spin" ? element
          : target === "brake" ? brakeElement
          : target === "jitter" ? jitterElement
          : target === "traveller" ? turns[spokes.length]!
          : typeof target === "number" ? shift(target)
          : "rotation" in target ? turns[target.rotation]!
          : shift(target.selfRotation).firstElementChild!;
        return node.animate(frames, options);
      });
      controller.start();
    };
    update();
    reducedMotion.addEventListener("change", update);
    return () => {
      reducedMotion.removeEventListener("change", update);
      controller?.dispose();
    };
  }, []);

  const strokeWidth = STROKE_PIXELS / size;
  const percent = (units: number) => `${units / DRAWING_UNITS * 100}%`;
  const boxUnits = DRAWING_UNITS + VIEWPORT_PADDING * 2;
  const style = { "--loader-icon-size": `${boxUnits * size / DRAWING_UNITS}px` } as CSSProperties;
  return <span aria-hidden="true" className={className} data-loader-icon="" style={style}>
    <span className="absolute" style={{ inset: `${VIEWPORT_PADDING / boxUnits * 100}%` }}>
      <span className={layerClassName} ref={group}>
        <span className={layerClassName} ref={brake}>
          <span className={layerClassName} ref={jitter}>
            {spokes.map((path, index) => (
              <span className={layerClassName} key={path}>
                <span className={layerClassName}>
                  <span className={layerClassName} style={{ transformOrigin: midpoints[index]!.map(percent).join(" ") }}>
                    <Spoke path={path} strokeWidth={strokeWidth} />
                  </span>
                </span>
              </span>
            ))}
            <span className={layerClassName} style={{ opacity: 0 }}>
              <Spoke path={spokes[0]!} strokeWidth={strokeWidth} />
            </span>
          </span>
        </span>
      </span>
    </span>
  </span>;
}
