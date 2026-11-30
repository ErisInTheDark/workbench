/*
 * Exports:
 * - TooltipNode: one open tooltip's place among layers, and the warm section its anchor sits in.
 * - TooltipLayers: own which tooltips are open, per-layer exclusivity, cascading closes, the pointer safe-area chain, and
 *   which warm section skips the show delay.
 * - tooltipLayers: the registry shared by every tooltip in the document.
 *
 * A tooltip whose anchor sits inside another tooltip's surface is owned by it and opens one layer higher.
 */

/** How long a warm section stays warm after its last tooltip closes, so gliding between neighbours skips the delay. */
const WARM_GRACE_MS = 400;

export interface TooltipNode {
  id: symbol;
  layer: number;
  /** The tooltip whose surface holds this anchor, one layer below. */
  owner: symbol | null;
  /** The nearest warm section around the anchor, if any. */
  section?: Element | null;
}

interface OpenTooltip extends TooltipNode {
  close: () => void;
  isPointerLocallySafe: (x: number, y: number) => boolean;
}

export class TooltipLayers {
  #open = new Map<symbol, OpenTooltip>();
  #cooling: { section: Element; at: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  isOpen(id: symbol) {
    return this.#open.has(id);
  }

  /** A section is warm while one of its tooltips shows, and briefly after the last closes. */
  isWarm(section: Element | null) {
    if (!section) return false;
    if ([...this.#open.values()].some(tooltip => tooltip.section === section)) return true;
    return this.#cooling?.section === section && this.now() - this.#cooling.at < WARM_GRACE_MS;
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
    if (tooltip.section) this.#cooling = { section: tooltip.section, at: this.now() };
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
