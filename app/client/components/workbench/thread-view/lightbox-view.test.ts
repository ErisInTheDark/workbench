/*
 * No production exports. Protects lightbox zoom staying anchored under the pointer and panning never losing the image.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LightboxView } from "./lightbox-view.ts";

const bounds = { viewport: { width: 1000, height: 800 }, image: { width: 800, height: 600 } };

/** Where an image pixel, given relative to the image centre at scale 1, lands on screen relative to the viewport centre. */
function screenPoint(view: LightboxView, pixel: { x: number; y: number }) {
  return { x: view.x + pixel.x * view.scale, y: view.y + pixel.y * view.scale };
}

test("zooming keeps the image pixel under the pointer in place", () => {
  const pointer = { x: 120, y: -80 };
  const zoomed = LightboxView.zoomAt(LightboxView.fitted, 3, pointer, bounds);
  assert.deepEqual(screenPoint(zoomed, pointer), pointer);
  const pixel = { x: (pointer.x - zoomed.x) / zoomed.scale, y: (pointer.y - zoomed.y) / zoomed.scale };
  const further = LightboxView.zoomAt(zoomed, 1.5, pointer, bounds);
  assert.deepEqual(screenPoint(further, pixel), pointer);
});

test("zoom reaches below the fitted size down to the minimum and up to the maximum, and the fitted image pans freely", () => {
  assert.equal(LightboxView.zoomAt(LightboxView.fitted, 0.5, { x: 0, y: 0 }, bounds).scale, 0.5);
  assert.equal(LightboxView.zoomAt(LightboxView.fitted, 0.001, { x: 0, y: 0 }, bounds).scale, LightboxView.MIN_SCALE);
  assert.equal(LightboxView.zoomAt(LightboxView.fitted, 100, { x: 0, y: 0 }, bounds).scale, LightboxView.MAX_SCALE);
  assert.deepEqual(LightboxView.panBy(LightboxView.fitted, { x: 300, y: -300 }, bounds), { scale: 1, x: 300, y: -300 });
});

test("a pan stops only where the image would leave the screen, keeping a sliver to grab", () => {
  for (const view of [LightboxView.fitted, { scale: 2, x: 0, y: 0 }, { scale: 0.25, x: 0, y: 0 }]) {
    const panned = LightboxView.panBy(view, { x: 50_000, y: -50_000 }, bounds);
    const left = panned.x - bounds.image.width * panned.scale / 2;
    const bottom = panned.y + bounds.image.height * panned.scale / 2;
    assert.equal(bounds.viewport.width / 2 - left, LightboxView.KEEP_VISIBLE_PX, "its left edge sits a sliver inside the right edge");
    assert.equal(bottom + bounds.viewport.height / 2, LightboxView.KEEP_VISIBLE_PX, "its bottom edge sits a sliver below the top edge");
  }
});

test("a click on the fitted image zooms into the clicked spot, and a click on any other view returns to fitted", () => {
  const point = { x: 50, y: 40 };
  const zoomed = LightboxView.toggleAt(LightboxView.fitted, point, bounds);
  assert.equal(zoomed.scale, LightboxView.CLICK_SCALE);
  assert.deepEqual(screenPoint(zoomed, point), point);
  assert.deepEqual(LightboxView.toggleAt(zoomed, point, bounds), LightboxView.fitted);
  assert.deepEqual(LightboxView.toggleAt({ scale: 0.5, x: 0, y: 0 }, point, bounds), LightboxView.fitted, "a zoomed-out view also returns to fitted");
});
