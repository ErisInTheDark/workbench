/*
 * Exports:
 * - default WorkbenchStatusFrame: the hairline status frame sidebar thread rows and folders draw over their box, in the current
 *   text colour; dashed ("6 4") when the thread waits on the user or stopped.
 */

export default function WorkbenchStatusFrame({ className = "", dashed, fill = "none", radius = 12.8, strokeOpacity = 1 }: {
  className?: string;
  dashed: boolean;
  fill?: string;
  /** Corner radius in px, matching the box the frame overlays. */
  radius?: number;
  strokeOpacity?: number;
}) {
  return (
    <svg aria-hidden="true" className={`pointer-events-none absolute inset-0 size-full ${className}`}>
      <rect
        x="0.5" y="0.5" width="calc(100% - 1px)" height="calc(100% - 1px)" rx={radius} fill={fill} stroke="currentColor" strokeWidth="1"
        strokeOpacity={strokeOpacity} strokeDasharray={dashed ? "6 4" : undefined} vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
