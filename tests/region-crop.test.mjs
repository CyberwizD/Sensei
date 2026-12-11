import test from "node:test";
import assert from "node:assert/strict";

import {
  fitCropSize,
  imagePointFromClient,
  normalizeCropRect,
} from "../extension/sidepanel/js/region-crop.js";

test("display coordinates map to source-image coordinates", () => {
  const point = imagePointFromClient(
    250,
    150,
    { left: 50, top: 50, width: 400, height: 200 },
    1600,
    800,
  );
  assert.deepEqual(point, { x: 800, y: 400 });
});

test("crop rectangles normalize reverse drags and clamp to image bounds", () => {
  assert.deepEqual(
    normalizeCropRect({ x: 900, y: 700 }, { x: -20, y: 100 }, { width: 800, height: 600 }),
    { x: 0, y: 100, width: 800, height: 500 },
  );
});

test("tiny crop rectangles are rejected", () => {
  assert.equal(
    normalizeCropRect({ x: 10, y: 10 }, { x: 20, y: 15 }, { width: 800, height: 600 }),
    null,
  );
});

test("large crops are resized within backend image limits", () => {
  assert.deepEqual(fitCropSize(3000, 2000), { width: 1440, height: 960 });
  assert.deepEqual(fitCropSize(800, 600), { width: 800, height: 600 });
});
