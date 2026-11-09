/*
 * Exports:
 * - ARC_HELD_FRAME_TYPE: the content type of a held-paths frame.
 * - ArcHeldFrameFile: one mapped file: its repository's index, path and bytes (null where absent).
 * - encodeArcHeldFrame: a held-paths view as frame chunks to write in order; extra fields join the header.
 * - decodeArcHeldFrame: a frame's header and mapped files as views of the frame; throws for a broken frame.
 */
export declare const ARC_HELD_FRAME_TYPE: "application/vnd.workbench.arc-held";

export interface ArcHeldFrameFile<Repository = unknown, Path = unknown> {
  repository: Repository;
  path: Path;
  contents: Buffer | null;
}

export function encodeArcHeldFrame(view: {
  repositories: readonly object[];
  files: ReadonlyArray<ArcHeldFrameFile<number, string>>;
  [extra: string]: unknown;
}): Buffer[];

/** Header values are unvalidated JSON; callers conform them. */
export function decodeArcHeldFrame(frame: Buffer): { header: Record<string, unknown>; repositories: unknown; files: ArcHeldFrameFile[] };
