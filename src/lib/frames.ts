/**
 * Frame planning for the animated-sticker encoder.
 *
 * Everything here is pure and free of DOM/type imports so `node --test` can
 * exercise it directly. The encoder only needs three things from a frame pair:
 * which rectangle actually changed, what quality to use next, and when dropping
 * frames is unavoidable.
 */

export type Rect = { x: number; y: number; w: number; h: number };

/** Quality ladder, highest first. */
export const QUALITIES = [0.92, 0.82, 0.7, 0.55, 0.42, 0.3, 0.2];

/** Compare every second pixel on both axes. */
export const DIFF_STEP = 2;
/** Summed RGB distance above which a sampled pixel counts as changed. */
export const DIFF_DELTA = 12;
/** Padding around the changed region so lossy edge artefacts stay covered. */
export const DIFF_MARGIN = 12;
/** Above this share of changed samples the whole frame is re-encoded. */
export const DIFF_FULL_RATIO = 0.6;
/** Share of the byte limit the encoder aims for, leaving room for estimation error. */
export const BUDGET_TARGET = 0.94;

/**
 * Clamps a rectangle to the canvas, snaps its origin to an even pixel (WebP
 * stores frame offsets divided by two) and keeps width/height at least 2.
 */
export function snapRect(rect: Rect, width: number, height: number): Rect {
  const left = Math.max(0, Math.min(width - 1, Math.floor(rect.x)));
  const top = Math.max(0, Math.min(height - 1, Math.floor(rect.y)));
  const right = Math.max(left + 1, Math.min(width, Math.ceil(rect.x + rect.w)));
  const bottom = Math.max(top + 1, Math.min(height, Math.ceil(rect.y + rect.h)));

  const x = Math.max(0, Math.min(width - 2, Math.floor(left / 2) * 2));
  const y = Math.max(0, Math.min(height - 2, Math.floor(top / 2) * 2));
  const w = Math.min(width - x, Math.max(2, Math.ceil((right - x) / 2) * 2));
  const h = Math.min(height - y, Math.max(2, Math.ceil((bottom - y) / 2) * 2));

  return { x, y, w, h };
}

/**
 * Bounding box of what actually changed between two RGBA frames.
 * `null` means the frames are identical, so the previous frame's duration can
 * simply be extended. A large change returns the whole canvas.
 */
export function diffRect(
  prev: Uint8ClampedArray,
  next: Uint8ClampedArray,
  width: number,
  height: number,
): Rect | null {
  if (prev.length !== next.length) {
    return { x: 0, y: 0, w: width, h: height };
  }

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let changed = 0;
  let samples = 0;

  for (let y = 0; y < height; y += DIFF_STEP) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += DIFF_STEP) {
      samples += 1;
      const i = row + x * 4;
      const distance =
        Math.abs(next[i] - prev[i]) +
        Math.abs(next[i + 1] - prev[i + 1]) +
        Math.abs(next[i + 2] - prev[i + 2]);
      if (distance > DIFF_DELTA) {
        changed += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0) {
    return null;
  }
  if (changed / Math.max(1, samples) > DIFF_FULL_RATIO) {
    return { x: 0, y: 0, w: width, h: height };
  }

  return snapRect(
    {
      x: minX - DIFF_MARGIN,
      y: minY - DIFF_MARGIN,
      w: maxX - minX + DIFF_STEP + DIFF_MARGIN * 2,
      h: maxY - minY + DIFF_STEP + DIFF_MARGIN * 2,
    },
    width,
    height,
  );
}

/** Copies one rectangle out of a full RGBA frame. */
export function cropPixels(
  pixels: Uint8ClampedArray,
  width: number,
  rect: Rect,
): Uint8ClampedArray<ArrayBuffer> {
  const rowBytes = rect.w * 4;
  const out = new Uint8ClampedArray(rowBytes * rect.h);
  for (let row = 0; row < rect.h; row += 1) {
    const from = ((rect.y + row) * width + rect.x) * 4;
    out.set(pixels.subarray(from, from + rowBytes), row * rowBytes);
  }
  return out;
}

/**
 * Estimates the final file size from what has been encoded so far.
 *
 * `recentBytes` is a moving average of the last frames, which matters because
 * the first frame covers the whole canvas while later frames are usually small
 * changed rectangles — averaging over all frames would hugely overestimate.
 */
export function projectFinalBytes(options: {
  bytes: number;
  recentBytes: number | null;
  encodedFrames: number;
  totalFrames: number;
}): number {
  const { bytes, recentBytes, encodedFrames, totalFrames } = options;
  const remaining = Math.max(0, totalFrames - encodedFrames);
  const perFrame = recentBytes ?? (encodedFrames > 0 ? bytes / encodedFrames : 0);
  return bytes + perFrame * remaining;
}

/**
 * Picks the next quality: the best level whose projected size fits the budget,
 * but never more than one step away from the current level.
 *
 * Frame sizes scale roughly with the quality setting, so the target level is
 * found by scaling the measured per-frame size rather than walking the ladder.
 * The one-step limit keeps consecutive frames visually similar: jumping several
 * steps at once makes the sticker flicker. Without a measurement yet (first
 * frame) the current quality is kept.
 */
export function chooseQualityIndex(options: {
  currentIndex: number;
  bytes: number;
  recentBytes: number | null;
  remainingFrames: number;
  limit: number;
}): number {
  const { currentIndex, bytes, recentBytes, remainingFrames, limit } = options;
  if (recentBytes === null) {
    return currentIndex;
  }

  const budget = limit * BUDGET_TARGET;
  const scale = (index: number) => recentBytes * (QUALITIES[index] / QUALITIES[currentIndex]);

  let best = QUALITIES.length - 1;
  for (let index = 0; index < QUALITIES.length; index += 1) {
    if (bytes + scale(index) * remainingFrames <= budget) {
      best = index;
      break;
    }
  }

  const lowest = Math.max(0, currentIndex - 1);
  const highest = Math.min(QUALITIES.length - 1, currentIndex + 1);
  return Math.max(lowest, Math.min(highest, best));
}

/**
 * Whether the encoder should halve the frame rate: quality is at its lowest
 * step and the projected file is still above the target. Frames are stored as
 * diffs, so the rate has to be halved *before* the dropped frame is encoded.
 */
export function shouldHalveFrameRate(options: {
  qualityIndex: number;
  stride: number;
  totalFrames: number;
  encodedFrames: number;
  projectedBytes: number;
  limit: number;
}): boolean {
  const { qualityIndex, stride, totalFrames, encodedFrames, projectedBytes, limit } = options;
  if (qualityIndex < QUALITIES.length - 1 || encodedFrames < 2) {
    return false;
  }
  // Never drop below two frames: the sticker has to stay animated.
  if (totalFrames / stride < 2) {
    return false;
  }
  return projectedBytes > limit * BUDGET_TARGET;
}
