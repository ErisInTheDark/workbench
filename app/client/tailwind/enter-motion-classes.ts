/*
 * Exports:
 * - enterMotionClassName: shared Tailwind entry transition with starting and reduced-motion states.
 * - disclosureMotionClassName: a `details` element whose content eases open and shut; its open height is
 *   `--disclosure-content-height` where set, for browsers that cannot ease to `auto`.
 * - swapMotionClassName/textSwapMotionClassName: a keyed icon, or keyed text, that eases in whenever its key changes.
 * - presenceMotionClassName/presenceShownClassName/presenceHiddenClassName: a mounted element easing in and out as it shows and hides.
 * The newer classes move on the theme's surface rhythm, which motion-timing hands Web Animations.
 */

export const enterMotionClassName = `
  h-auto overflow-visible opacity-100 transform-[translateY(0)]
  [interpolate-size:allow-keywords] [transition-behavior:allow-discrete]
  [transition:
    height 220ms cubic-bezier(0.16,1,0.3,1),
    opacity 220ms cubic-bezier(0.16,1,0.3,1),
    transform 220ms cubic-bezier(0.16,1,0.3,1),
    overflow 0s linear 220ms
  ]
  starting:(h-0 overflow-clip opacity-0 transform-[translateY(0.35rem)])
  motion-reduce:(overflow-visible opacity-100 transform-none [transition:none])
`;

export const disclosureMotionClassName = `
  [interpolate-size:allow-keywords]
  details-content:(
    h-0 overflow-x-visible overflow-y-clip opacity-0
    [transition:
      height var(--transition-duration-surface) var(--ease-surface),
      opacity var(--transition-duration-surface) var(--ease-surface),
      content-visibility var(--transition-duration-surface) allow-discrete
    ]
  )
  open:details-content:(h-[var(--disclosure-content-height,auto)] opacity-100)
  motion-reduce:details-content:[transition:none]
`;

export const swapMotionClassName = `
  opacity-100 transform-none
  [transition:opacity var(--transition-duration-surface) var(--ease-surface),transform var(--transition-duration-surface) var(--ease-surface)]
  starting:(opacity-0 transform-[scale(0.6)])
  motion-reduce:[transition:none]
`;

export const textSwapMotionClassName = `
  opacity-100 transform-none
  [transition:opacity var(--transition-duration-surface) var(--ease-surface),transform var(--transition-duration-surface) var(--ease-surface)]
  starting:(opacity-0 transform-[translateY(0.2rem)])
  motion-reduce:[transition:none]
`;

export const presenceMotionClassName = `
  [transition:
    opacity var(--transition-duration-surface) var(--ease-surface),
    transform var(--transition-duration-surface) var(--ease-surface),
    display var(--transition-duration-surface) allow-discrete
  ]
  starting:(opacity-0 transform-[scale(0.6)])
  motion-reduce:[transition:none]
`;
export const presenceShownClassName = "opacity-100 transform-none";
export const presenceHiddenClassName = "hidden opacity-0 transform-[scale(0.6)]";
