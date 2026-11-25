/*
 * Exports:
 * - default TickText: text whose changed characters tick up into place, the shared motion for changing times and counts.
 */
"use client";

export default function TickText({ className, text }: { className?: string; text: string }) {
  return (
    <span className={className}>
      {/* A space alone in an inline-block collapses to nothing, so spaces stay plain text. */}
      {[...text].map((character, index) => character === " " ? " " : (
        <span className="inline-block animate-tick motion-reduce:animate-none" key={`${index}:${character}`}>{character}</span>
      ))}
    </span>
  );
}
