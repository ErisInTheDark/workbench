/*
 * Exports:
 * - default ThreadEndPlacementController: decide when a layout change carries the reader to the committed end: through initial
 *   layout until reader intent releases it, and whenever the reader follows the end after that.
 */

export default class ThreadEndPlacementController {
  #released = false;

  /** Without a committed end target there is nowhere to carry the reader yet. */
  shouldPlace(hasEndTarget: boolean, following: boolean) {
    return hasEndTarget && (following || !this.#released);
  }

  release() {
    this.#released = true;
  }
}
