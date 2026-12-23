/*
 * Exports:
 * - SectionHeaderPlacement: a section header measured in viewport space, with the folder it stacks within.
 * - StuckSectionHeaders: the headers stacked at each edge, in visual order.
 * - stuckSectionHeaders: which section headers sit out of view past the scroll area's top or bottom edge, stacking in
 *   from it.
 */

export interface SectionHeaderPlacement {
  /** A folder's sub-sections stack only while their folder reaches their slot; the list's own sections have none. */
  folder: { bottom: number; id: string; top: number } | null;
  id: string;
  /** Where its top sits in the list, unstacked. */
  top: number;
}

export interface StuckSectionHeaders {
  bottom: string[];
  top: string[];
}

/**
 * Headers stack in from each edge in list order, one `pitch` apart: a header joins the top stack once it has scrolled
 * above its slot there, and the bottom stack while it sits below its slot there. A folder's sub-sections stack just
 * inside the list's own bottom stack, above a slot for each of the list's sections, and leave both stacks once their
 * folder no longer reaches their slot.
 */
export function stuckSectionHeaders (
  headers: readonly SectionHeaderPlacement[],
  edges: { bottom: number; pitch: number; top: number },
): StuckSectionHeaders {
  const groups = new Map<string, SectionHeaderPlacement[]>();
  for (const header of headers) {
    const key = header.folder?.id ?? "";
    groups.set(key, [...groups.get(key) ?? [], header]);
  }
  const list = groups.get("") ?? [];
  // Resting on its slot counts as stacked: the bottom stack is where the list's headers rest at the end of the scroll, so
  // closed sections stay stacked all the way there and never switch over.
  const listBottom = list.filter((header, index) => header.top > edges.bottom - (list.length - index) * edges.pitch - 1);
  const listTop = list.filter((header, index) => !listBottom.includes(header) && header.top < edges.top + index * edges.pitch);
  const folderTop: string[] = [];
  const folderBottom: string[] = [];
  const inner = edges.bottom - list.length * edges.pitch;
  for (const [key, group] of groups) {
    if (!key) continue;
    group.forEach((header, index) => {
      const folder = header.folder;
      if (!folder) return;
      const bottomSlot = inner - (group.length - index) * edges.pitch;
      const topSlot = edges.top + index * edges.pitch;
      if (header.top > bottomSlot - 1 && folder.top < bottomSlot - 1) folderBottom.push(header.id);
      else if (header.top < topSlot && folder.bottom > topSlot + edges.pitch) folderTop.push(header.id);
    });
  }
  return {
    bottom: [...folderBottom, ...listBottom.map(header => header.id)],
    top: [...folderTop, ...listTop.map(header => header.id)],
  };
}
