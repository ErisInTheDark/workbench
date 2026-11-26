/*
 * Exports:
 * - TooltipNode: one open tooltip's place among layers.
 * - TooltipLayers: own which tooltips are open, per-layer exclusivity, cascading closes, and the pointer safe-area chain.
 * - tooltipLayers: the registry shared by every tooltip in the document.
 *
 * A tooltip whose anchor sits inside another tooltip's surface is owned by it and opens one layer higher.
 */

export interface TooltipNode {
  id: symbol;
  layer: number;
  /** The tooltip whose surface holds this anchor, one layer below. */
  owner: symbol | null;
}

interface OpenTooltip extends TooltipNode {
  close: () => void;
  isPointerLocallySafe: (x: number, y: number) => boolean;
}

export class TooltipLayers {
  #open = new Map<symbol, OpenTooltip>();

  isOpen(id: symbol) {
    return this.#open.has(id);
  }

  /** Opening a tooltip closes every other tooltip on its layer, and with them everything they hold open. */
  open(node: TooltipNode, ports: Pick<OpenTooltip, "close" | "isPointerLocallySafe">) {
    for (const other of [...this.#open.values()]) {
      if (other.id !== node.id && other.layer === node.layer && this.#open.has(other.id)) this.close(other.id);
    }
    this.#open.set(node.id, { ...node, ...ports });
  }

  /** Closing a tooltip closes every higher layer it owns. */
  close(id: symbol) {
    const tooltip = this.#open.get(id);
    if (!tooltip) return;
    this.#open.delete(id);
    for (const child of this.#children(id)) this.close(child.id);
    tooltip.close();
  }

  /** The pointer may rest on this tooltip's own area or on anything it holds open. */
  isPointerSafe(id: symbol, x: number, y: number): boolean {
    const tooltip = this.#open.get(id);
    if (!tooltip) return false;
    return tooltip.isPointerLocallySafe(x, y) || this.#children(id).some((child) => this.isPointerSafe(child.id, x, y));
  }

  #children(id: symbol) {
    return [...this.#open.values()].filter((tooltip) => tooltip.owner === id);
  }
}

export const tooltipLayers = new TooltipLayers();
