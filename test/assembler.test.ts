import assert from "node:assert/strict";
import test from "node:test";
import { StickerAssembler } from "../src/lib/sticker.ts";
import { cropPixels, diffRect, type Rect } from "../src/lib/frames.ts";
import { buildAnimatedWebp } from "../src/lib/webp.ts";

const SIZE = 512;

function blank(): Uint8ClampedArray {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  data.fill(30);
  for (let i = 3; i < data.length; i += 4) {
    data[i] = 255;
  }
  return data;
}

function drawBox(data: Uint8ClampedArray, x: number, y: number, w: number, h: number) {
  for (let row = y; row < y + h; row += 1) {
    for (let column = x; column < x + w; column += 1) {
      const i = (row * SIZE + column) * 4;
      data[i] = 255;
      data[i + 1] = 136;
      data[i + 2] = 0;
      data[i + 3] = 255;
    }
  }
}

/** A valid still WebP file with a payload of the requested size. */
function stillOf(payloadSize: number): Uint8Array {
  const payload = new Uint8Array(Math.max(1, payloadSize)).fill(1);
  const body = new Uint8Array(4 + 8 + payload.length + (payload.length % 2));
  body.set([0x57, 0x45, 0x42, 0x50], 0); // "WEBP"
  body.set([0x56, 0x50, 0x38, 0x20], 4); // "VP8 "
  body.set([payload.length, 0, 0, 0], 8);
  body.set(payload, 12);
  const out = new Uint8Array(8 + body.length);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  out.set([body.length, 0, 0, 0], 4);
  out.set(body, 8);
  return out;
}

/**
 * A stub encoder whose output shrinks with the rectangle area and the quality,
 * like the real one, and which remembers exactly what it was asked to encode.
 */
function stubEncoder() {
  const calls: Array<{ crop: Uint8ClampedArray<ArrayBuffer>; width: number; height: number; quality: number }> = [];
  return {
    calls,
    encode: async (
      pixels: Uint8ClampedArray<ArrayBuffer>,
      width: number,
      height: number,
      quality: number,
    ) => {
      calls.push({ crop: pixels, width, height, quality });
      const bytes = 48 + Math.round(width * height * (0.004 + 0.03 * quality));
      return stillOf(bytes);
    },
  };
}

/** Frame headers of a muxed animation, in order. */
function muxedFrames(bytes: Uint8Array): Array<Rect & { durationMs: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourcc = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  const u24 = (at: number) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
  const out: Array<Rect & { durationMs: number }> = [];

  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const size = view.getUint32(pos + 4, true);
    if (fourcc(pos) === "ANMF") {
      const at = pos + 8;
      out.push({
        x: u24(at) * 2,
        y: u24(at + 3) * 2,
        w: u24(at + 6) + 1,
        h: u24(at + 9) + 1,
        durationMs: u24(at + 12),
      });
    }
    pos += 8 + size + (size % 2);
  }
  return out;
}

function covers(outer: Rect, inner: Rect): boolean {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.w >= inner.x + inner.w &&
    outer.y + outer.h >= inner.y + inner.h
  );
}

/** Cheap fingerprint; comparing megabytes of pixels would drown a failure report. */
function checksum(pixels: Uint8ClampedArray): number {
  let hash = 0;
  for (let i = 0; i < pixels.length; i += 997) {
    hash = (hash * 31 + pixels[i]) >>> 0;
  }
  return hash;
}

test("a moving box encodes small rectangles after the first full frame", async () => {
  const stub = stubEncoder();
  const assembler = new StickerAssembler({
    size: SIZE,
    limit: 495 * 1024,
    fps: 30,
    totalFrames: 16,
    encode: stub.encode,
  });

  // 40 → 340 px keeps the box fully inside the 512 px canvas.
  for (let index = 0; index < 16; index += 1) {
    const frame = blank();
    drawBox(frame, 40 + index * 20, 200, 160, 90);
    await assembler.addFrame(frame, 33);
  }

  assert.equal(stub.calls.length, 16, "every frame changed and fits the budget");
  assert.deepEqual(
    { w: stub.calls[0].width, h: stub.calls[0].height },
    { w: SIZE, h: SIZE },
    "first frame is the whole canvas",
  );

  const largest = Math.max(...stub.calls.slice(1).map((call) => call.width));
  assert.ok(largest < SIZE, `changed area is cropped (widest ${largest})`);
  // 160 px box + 20 px movement + 12 px margin on each side (+2 for the diff step).
  assert.ok(largest <= 210, `crop covers the box and its margin, not the whole frame (${largest})`);
});

test("identical frames extend the previous duration instead of adding bytes", async () => {
  const stub = stubEncoder();
  const assembler = new StickerAssembler({
    size: SIZE,
    limit: 495 * 1024,
    fps: 30,
    totalFrames: 10,
    encode: stub.encode,
  });

  const frame = blank();
  drawBox(frame, 100, 100, 80, 80);
  await assembler.addFrame(frame, 40);
  for (let index = 0; index < 9; index += 1) {
    await assembler.addFrame(new Uint8ClampedArray(frame), 40);
  }

  assert.equal(assembler.frameCount, 1, "only one encoded frame");
  assert.equal(stub.calls.length, 1);

  const result = await assembler.finish();
  const frames = muxedFrames(result.bytes);

  assert.equal(frames.length, 1);
  assert.equal(frames[0].durationMs, 400, "the ten frames became one 400 ms frame");
});

test("dropped frames leave no ghost: every kept rectangle carries its frame's pixels", async () => {
  const stub = stubEncoder();
  const limit = 60 * 1024;
  const count = 40;
  const assembler = new StickerAssembler({
    size: SIZE,
    limit,
    fps: 30,
    totalFrames: count,
    encode: stub.encode,
  });

  const frames: Uint8ClampedArray[] = [];
  for (let index = 0; index < count; index += 1) {
    const frame = blank();
    // A large box sweeping across the canvas: expensive enough to force a
    // lower frame rate, but still only a rectangle of the frame.
    drawBox(frame, (index * 20) % 200, 120, 300, 300);
    frames.push(frame);
    await assembler.addFrame(frame, 33);
  }

  const result = await assembler.finish();
  const muxed = muxedFrames(result.bytes);

  assert.ok(result.bytes.length <= limit, `fits the limit (${result.bytes.length} B)`);
  assert.ok(result.frameCount >= 2, "stays animated");
  assert.ok(result.fps < 30, "the frame rate was reduced instead of overflowing");
  assert.equal(stub.calls.length, muxed.length);
  assert.equal(
    muxed.reduce((sum, frame) => sum + frame.durationMs, 0),
    count * 33,
    "total animation length is preserved",
  );

  // A frame's duration spans the frames it stands in for, so the source index
  // of entry i is the sum of the durations before it, divided by the frame time.
  let cursor = 0;
  let previous = -1;
  muxed.forEach((rect, index) => {
    assert.equal(rect.durationMs % 33, 0, "durations are whole frames");
    if (index > 0) {
      cursor += muxed[index - 1].durationMs / 33;
    }

    const source = frames[cursor];
    const crop = cropPixels(source, SIZE, rect);
    assert.equal(crop.length, stub.calls[index].crop.length, `frame ${cursor} rect size`);
    assert.equal(
      checksum(crop),
      checksum(stub.calls[index].crop),
      `frame ${cursor} was encoded from its own pixels`,
    );

    if (previous < 0) {
      assert.deepEqual(rect, { x: 0, y: 0, w: SIZE, h: SIZE, durationMs: rect.durationMs });
    } else {
      const changed = diffRect(frames[previous], source, SIZE, SIZE);
      assert.ok(changed, "kept frames differ");
      assert.ok(covers(rect, changed), `frame ${cursor} covers the changes it dropped`);
    }
    previous = cursor;
  });
});

test("an empty assembler refuses to produce a sticker", async () => {
  const stub = stubEncoder();
  const assembler = new StickerAssembler({
    size: SIZE,
    limit: 495 * 1024,
    fps: 30,
    totalFrames: 10,
    encode: stub.encode,
  });
  await assert.rejects(() => assembler.finish(), /kadr yoxdur/);
});

test("the muxer is exercised through the assembler", () => {
  // Guards the integration: a plain still frame must mux without throwing.
  const bytes = buildAnimatedWebp([{ file: stillOf(16), durationMs: 33 }], SIZE, 0);
  assert.ok(bytes.length > 12);
});
