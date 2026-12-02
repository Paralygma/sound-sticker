import assert from "node:assert/strict";
import test from "node:test";
import { buildAnimatedWebp } from "../src/lib/webp.ts";

const u32 = (value: number) =>
  Uint8Array.from([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);

const ascii = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function chunk(id: string, payload: Uint8Array): Uint8Array {
  const pad = payload.length % 2 === 1 ? Uint8Array.of(0) : new Uint8Array(0);
  return concat([ascii(id), u32(payload.length), payload, pad]);
}

/** Builds a syntactically valid still WebP (bitstream contents are irrelevant). */
function stillWebp(payloadSize = 20): Uint8Array {
  const body = concat([ascii("WEBP"), chunk("VP8 ", new Uint8Array(payloadSize).fill(7))]);
  return concat([ascii("RIFF"), u32(body.length), body]);
}

type ParsedChunk = { id: string; payload: Uint8Array };

function parseChunks(bytes: Uint8Array): ParsedChunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = (at: number) =>
    String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

  const out: ParsedChunk[] = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const size = view.getUint32(pos + 4, true);
    out.push({ id: id(pos), payload: bytes.subarray(pos + 8, pos + 8 + size) });
    pos += 8 + size + (size % 2);
  }
  return out;
}

const readU24 = (payload: Uint8Array, offset: number) =>
  payload[offset] | (payload[offset + 1] << 8) | (payload[offset + 2] << 16);

test("writes an animated RIFF container with canvas size and loop count", () => {
  const bytes = buildAnimatedWebp(
    [
      { file: stillWebp(), durationMs: 40 },
      { file: stillWebp(), durationMs: 40 },
    ],
    512,
    0,
  );

  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), "WEBP");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(4, true), bytes.length - 8, "RIFF size covers the payload");

  const chunks = parseChunks(bytes);
  assert.deepEqual(
    chunks.map((entry) => entry.id),
    ["VP8X", "ANIM", "ANMF", "ANMF"],
  );

  const vp8x = chunks[0].payload;
  assert.equal(vp8x[0], 0x02, "animation flag only (opaque frames)");
  assert.equal(readU24(vp8x, 4), 511);
  assert.equal(readU24(vp8x, 7), 511);

  const anim = chunks[1].payload;
  assert.deepEqual([...anim], [0, 0, 0, 0, 0, 0], "transparent background, loop forever");

  const frame = chunks[2].payload;
  assert.equal(readU24(frame, 0), 0);
  assert.equal(readU24(frame, 3), 0);
  assert.equal(readU24(frame, 6), 511);
  assert.equal(readU24(frame, 9), 511);
  assert.equal(readU24(frame, 12), 40);
  assert.equal(frame[15], 0x02, "do not blend, so only the frame rectangle changes");
});

test("honours per-frame rectangles and durations", () => {
  const bytes = buildAnimatedWebp(
    [
      { file: stillWebp(), durationMs: 33 },
      { file: stillWebp(), durationMs: 66, x: 64, y: 32, width: 128, height: 96 },
    ],
    512,
    0,
  );

  const chunks = parseChunks(bytes);
  const full = chunks[2].payload;
  const partial = chunks[3].payload;

  assert.equal(readU24(full, 9), 511);
  assert.equal(readU24(partial, 0), 32, "frame x is stored divided by two");
  assert.equal(readU24(partial, 3), 16, "frame y is stored divided by two");
  assert.equal(readU24(partial, 6), 127, "frame width minus one");
  assert.equal(readU24(partial, 9), 95, "frame height minus one");
  assert.equal(readU24(partial, 12), 66);
  assert.equal(partial[15], 0x02);
});

test("rejects frames that would break the WebP frame layout", () => {
  assert.throws(
    () =>
      buildAnimatedWebp([{ file: stillWebp(), durationMs: 40, x: 33, y: 0 }], 512),
    /cüt olmalıdır/,
  );
  assert.throws(
    () =>
      buildAnimatedWebp(
        [{ file: stillWebp(), durationMs: 40, x: 0, y: 0, width: 512, height: 512 }],
        256,
      ),
    /kənara çıxır/,
  );
  assert.throws(() => buildAnimatedWebp([], 512), /kadr yoxdur/);
});

test("pads odd payloads and keeps the RIFF size consistent", () => {
  const bytes = buildAnimatedWebp([{ file: stillWebp(21), durationMs: 40 }], 512, 0);

  assert.equal(bytes.length % 2, 0, "chunks are padded to even sizes");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(4, true), bytes.length - 8);

  const anmf = parseChunks(bytes).find((entry) => entry.id === "ANMF");
  assert.ok(anmf);
  // header (16) + "VP8 " chunk header (8) + payload (21) + pad (1)
  assert.equal(anmf.payload.length, 16 + 8 + 22);
});
