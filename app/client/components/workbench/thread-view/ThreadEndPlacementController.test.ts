/*
 * No exports. Tests protect end placement through initial layout until reader intent, and for a reader following the end after it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import ThreadEndPlacementController from "./ThreadEndPlacementController";

test("initial layout commits keep placing at the committed end until reader intent", () => {
  const controller = new ThreadEndPlacementController();

  assert.equal(controller.shouldPlace(false, false), false);
  assert.equal(controller.shouldPlace(true, false), true);

  controller.release();
  assert.equal(controller.shouldPlace(true, false), false);
});

test("a reader following the end is carried to it after initial placement released", () => {
  const controller = new ThreadEndPlacementController();
  controller.release();

  assert.equal(controller.shouldPlace(true, true), true);
  assert.equal(controller.shouldPlace(false, true), false, "no committed end to carry them to");
});
