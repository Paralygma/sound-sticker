import assert from "node:assert/strict";
import test from "node:test";
import {
  DIFF_MARGIN,
  QUALITIES,
  chooseQualityIndex,
  cropPixels,
  diffRect,
  projectFinalBytes,
  shouldHalveFrameRate,
  snapRect,
} from "../src/lib/frames.ts";

function frame(width = 512, height = 512, fill = 0): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(fill);
  return data;
}

function paint(data: Uint8ClampedArray, width: number, x: number, y: number, w: number, h: number) {
  for (let row = y; row < y + h; row += 1) {
    for (let column = x; column < x + w; column += 1) {
      const i = (row * width + column) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = 255;
    }
  }
}

test("identical frames report no change", () => {
  const a = frame();
  const b = frame();
  assert.equal(diffRect(a, b, 512, 512), null);
});

test("a small change yields an even, padded rectangle that covers it", () => {
  const before = frame();
  const after = frame();
  paint(after, 512, 100, 100, 40, 40);

  const rect = diffRect(before, after, 512, 512);
  assert.ok(rect);
  assert.equal(rect.x % 2, 0);
  assert.equal(rect.y % 2, 0);
  assert.ok(rect.x <= 100 && rect.y <= 100, "rectangle starts at or before the change");
  assert.ok(rect.x + rect.w >= 140 && rect.y + rect.h >= 140, "rectangle covers the change");
  assert.ok(rect.w < 512 && rect.h < 512, "unchanged area is not re-encoded");
  assert.ok(rect.x <= 100 - DIFF_MARGIN + 2, "margin is included");
});

test("a large change falls back to the whole frame", () => {
  const before = frame();
  const after = frame(512, 512, 255);
  assert.deepEqual(diffRect(before, after, 512, 512), { x: 0, y: 0, w: 512, h: 512 });
});

test("mismatched buffers are treated as a full change", () => {
  assert.deepEqual(diffRect(frame(8, 8), frame(4, 4), 8, 8), { x: 0, y: 0, w: 8, h: 8 });
});

test("snapRect clamps into the canvas and keeps even coordinates", () => {
  // The rect spans x ∈ [-30, 370), so only 370 px of it are inside the canvas.
  assert.deepEqual(snapRect({ x: -30, y: -7, w: 400, h: 900 }, 512, 512), {
    x: 0,
    y: 0,
    w: 370,
    h: 512,
  });
  const rect = snapRect({ x: 501, y: 501, w: 50, h: 50 }, 512, 512);
  assert.ok(rect.x + rect.w <= 512);
  assert.ok(rect.y + rect.h <= 512);
  assert.equal(rect.x % 2, 0);
});

test("cropPixels copies exactly the requested region", () => {
  const pixels = frame(4, 4);
  pixels[0] = 10; // (0,0)
  pixels[(1 * 4 + 2) * 4] = 20; // (2,1)

  const rect = { x: 2, y: 1, w: 2, h: 2 };
  const cropped = cropPixels(pixels, 4, rect);

  assert.equal(cropped.length, 2 * 2 * 4);
  assert.equal(cropped[0], 20, "first pixel of the crop is (2,1)");
  assert.equal(cropped[4], 0);
});

test("projection follows the recent per-frame size, not the whole average", () => {
  // 10 KB already encoded, last frames ~2 KB, 90 frames to go.
  assert.equal(
    projectFinalBytes({ bytes: 10_000, recentBytes: 2000, encodedFrames: 10, totalFrames: 100 }),
    10_000 + 2000 * 90,
  );
  // With no recent sample it falls back to the running average.
  assert.equal(
    projectFinalBytes({ bytes: 10_000, recentBytes: null, encodedFrames: 10, totalFrames: 100 }),
    10_000 + 1000 * 90,
  );
  // Never projects past the planned frame count.
  assert.equal(
    projectFinalBytes({ bytes: 10_000, recentBytes: 1000, encodedFrames: 100, totalFrames: 100 }),
    10_000,
  );
});

test("quality aims at the best fitting step but moves at most one step per frame", () => {
  const limit = 495 * 1024;
  const base = { currentIndex: 0, bytes: 2000, recentBytes: 2000, remainingFrames: 90, limit };

  assert.equal(chooseQualityIndex(base), 0, "fits comfortably at the best quality");

  assert.equal(
    chooseQualityIndex({ ...base, bytes: 400 * 1024 }),
    1,
    "a far-off target still only steps down once",
  );
  assert.equal(
    chooseQualityIndex({ ...base, bytes: 480 * 1024 }),
    1,
    "the worst case does not fall straight to the floor",
  );

  const floor = { ...base, currentIndex: QUALITIES.length - 1 };
  assert.equal(chooseQualityIndex({ ...floor, bytes: 400 * 1024 }), QUALITIES.length - 1, "stays at the floor while it is required");
  assert.equal(chooseQualityIndex(floor), QUALITIES.length - 2, "climbs back only one step at a time");

  // Each call can move one step, so repeated calls converge on the target.
  let index = 0;
  for (let step = 0; step < QUALITIES.length; step += 1) {
    const next = chooseQualityIndex({ ...base, currentIndex: index, bytes: 480 * 1024 });
    assert.ok(next - index <= 1, "never jumps more than one step down");
    assert.ok(index - next <= 1, "never jumps more than one step up");
    index = next;
  }
  assert.equal(index, QUALITIES.length - 1, "converges on the level that fits");

  assert.equal(
    chooseQualityIndex({ ...base, recentBytes: null }),
    0,
    "the first frame has no measurement yet",
  );
});

test("the frame rate is halved only at the lowest quality and over budget", () => {
  const base = {
    qualityIndex: QUALITIES.length - 1,
    stride: 1,
    totalFrames: 300,
    encodedFrames: 40,
    projectedBytes: 900 * 1024,
    limit: 495 * 1024,
  };

  assert.equal(shouldHalveFrameRate(base), true);
  assert.equal(shouldHalveFrameRate({ ...base, qualityIndex: 0 }), false, "quality still has room");
  assert.equal(shouldHalveFrameRate({ ...base, projectedBytes: 400 * 1024 }), false, "already fits");
  assert.equal(shouldHalveFrameRate({ ...base, encodedFrames: 1 }), false, "keeps the start intact");
  assert.equal(shouldHalveFrameRate({ ...base, stride: 200 }), false, "never below two frames");
});

test("the quality ladder is ordered from best to smallest", () => {
  for (let i = 1; i < QUALITIES.length; i += 1) {
    assert.ok(QUALITIES[i] < QUALITIES[i - 1]);
  }
});
