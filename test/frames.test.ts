import assert from "node:assert/strict";
import test from "node:test";
import {
  DIFF_MARGIN,
  QUALITIES,
  applyDrop,
  chooseQualityIndex,
  cropPixels,
  diffRect,
  planBudget,
  projectFinalBytes,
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

test("quality steps down when over budget and back up when there is room", () => {
  const limit = 495 * 1024;
  assert.equal(chooseQualityIndex(0, 100 * 1024, limit), 0, "mid-range stays put");
  assert.equal(chooseQualityIndex(0, 800 * 1024, limit), 1, "over budget steps down");
  assert.equal(chooseQualityIndex(3, 100 * 1024, limit), 2, "plenty of headroom steps up");
  assert.equal(chooseQualityIndex(0, 10 * 1024, limit), 0, "cannot go above the best quality");
  assert.equal(
    chooseQualityIndex(QUALITIES.length - 1, 800 * 1024, limit),
    QUALITIES.length - 1,
    "cannot go below the lowest quality",
  );
});

test("applyDrop keeps durations intact", () => {
  const entries = Array.from({ length: 6 }, () => ({ durationMs: 33, id: Math.random() }));
  const dropped = applyDrop(entries, 2);

  assert.equal(dropped.length, 3);
  assert.equal(
    dropped.reduce((sum, entry) => sum + entry.durationMs, 0),
    6 * 33,
    "total animation length is preserved",
  );
  assert.deepEqual(applyDrop(entries, 1), entries);
});

test("planBudget lowers the frame rate until the file fits, but stays animated", () => {
  const entries = Array.from({ length: 40 }, () => ({ durationMs: 33 }));
  const mux = (items: { durationMs: number }[]) => new Uint8Array(items.length * 1000);

  const planned = planBudget(entries, 5000, mux);

  assert.ok(planned.bytes.length <= 5000, "fits the limit");
  assert.ok(planned.entries.length >= 2, "stays animated");
  assert.equal(planned.drop, 8);
  assert.equal(
    planned.entries.reduce((sum, entry) => sum + entry.durationMs, 0),
    40 * 33,
    "duration never shrinks",
  );
});

test("planBudget leaves a fitting file untouched", () => {
  const entries = Array.from({ length: 10 }, () => ({ durationMs: 33 }));
  const mux = (items: { durationMs: number }[]) => new Uint8Array(items.length * 100);

  const planned = planBudget(entries, 5000, mux);
  assert.equal(planned.drop, 1);
  assert.equal(planned.entries.length, 10);
});

test("the quality ladder is ordered from best to smallest", () => {
  for (let i = 1; i < QUALITIES.length; i += 1) {
    assert.ok(QUALITIES[i] < QUALITIES[i - 1]);
  }
});
