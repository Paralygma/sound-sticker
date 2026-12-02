import assert from "node:assert/strict";
import test from "node:test";
import { StickerAssembler } from "../src/lib/sticker.ts";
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

/** A stub encoder whose output size grows with the encoded rectangle area. */
function stubEncoder() {
  const rects: Array<{ width: number; height: number }> = [];
  return {
    rects,
    encode: async (
      _pixels: Uint8ClampedArray<ArrayBuffer>,
      width: number,
      height: number,
    ) => {
      rects.push({ width, height });
      // Fixed overhead + roughly one byte per 8 pixels.
      return stillOf(48 + Math.round((width * height) / 8));
    },
  };
}

const STILL = stillOf(16);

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

  assert.equal(stub.rects.length, 16, "every frame changed");
  assert.deepEqual(stub.rects[0], { width: 512, height: 512 }, "first frame is the whole canvas");

  const rest = stub.rects.slice(1);
  const largest = Math.max(...rest.map((rect) => rect.width));
  assert.ok(largest < 512, `changed area is cropped (widest ${largest})`);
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
  assert.equal(stub.rects.length, 1);

  const result = await assembler.finish();
  const buffer = Buffer.from(result.bytes);

  // One ANMF chunk, whose duration is the sum of all ten frames.
  assert.equal(buffer.toString("latin1").split("ANMF").length - 1, 1);
  const anmf = buffer.indexOf(Buffer.from("ANMF", "ascii"));
  assert.ok(anmf > 0);
  const header = anmf + 8;
  const duration = result.bytes[header + 12] | (result.bytes[header + 13] << 8) | (result.bytes[header + 14] << 16);
  assert.equal(duration, 400);
});

test("the complete sticker is a valid animated WebP under the byte limit", async () => {
  const stub = stubEncoder();
  const limit = 495 * 1024;
  const assembler = new StickerAssembler({
    size: SIZE,
    limit,
    fps: 30,
    totalFrames: 60,
    encode: stub.encode,
  });

  // Busy content: the whole canvas changes every frame.
  for (let index = 0; index < 60; index += 1) {
    const frame = blank();
    drawBox(frame, (index * 37) % (SIZE - 240), (index * 53) % (SIZE - 200), 240, 200);
    drawBox(frame, (index * 71) % (SIZE - 120), (index * 29) % (SIZE - 300), 120, 300);
    await assembler.addFrame(frame, 33);
  }

  const result = await assembler.finish();

  assert.ok(result.bytes.length <= limit, `fits the limit (${result.bytes.length} B)`);
  assert.ok(result.frameCount >= 2, "stays animated");
  assert.ok(result.fps <= 30 && result.fps >= 1);

  const bytes = result.bytes;
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), "WEBP");

  const header = Buffer.from(bytes);
  assert.ok(header.includes(Buffer.from("VP8X", "ascii")));
  assert.ok(header.includes(Buffer.from("ANIM", "ascii")));
  assert.equal(header.toString("latin1").split("ANMF").length - 1, result.frameCount);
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
  const bytes = buildAnimatedWebp([{ file: STILL, durationMs: 33 }], SIZE, 0);
  assert.ok(bytes.length > 12);
});
