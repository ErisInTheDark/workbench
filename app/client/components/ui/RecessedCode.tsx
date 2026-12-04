/*
 * Exports:
 * - default RecessedCode: wrapping monospace text on a faint tile, for commands, arguments and output shown inside cards.
 */
import type { ReactNode } from "react";

export default function RecessedCode({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <code className={`
    min-w-0 whitespace-pre-wrap rounded-[0.6rem] bg-fg/4 px-2.5 py-2 font-mono text-[0.8rem] leading-[1.55] text-text
    [overflow-wrap:anywhere] ${className}
  `}>{children}</code>;
}
