/**
 * Minimal animated-WebP muxer.
 *
 * Browsers can encode still WebP frames with `canvas.toBlob("image/webp")`,
 * but they cannot produce an animation. This module takes those still frames
 * and wraps their VP8 / VP8L bitstreams in a RIFF animation container:
 *
 *   RIFF <size> WEBP
 *     VP8X   animation flag + canvas size
 *     ANIM   background colour + loop count
 *     ANMF*  frame header (offset, size, duration, flags) + frame bitstream
 *
 * A frame may cover only part of the canvas: with the "do not blend" flag the
 * area outside the rectangle keeps the previous frame's pixels, so unchanged
 * regions are never encoded twice.
 */

const ascii = (value: string) => Uint8Array.from(value, (c) => c.charCodeAt(0));

const u32le = (value: number) =>
  Uint8Array.from([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);

const u24le = (value: number) =>
  Uint8Array.from([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff]);

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function chunk(id: string, payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  const pad = body.length % 2 === 1 ? Uint8Array.of(0) : new Uint8Array(0);
  return concat([ascii(id), u32le(body.length), body, pad]);
}

/** Pull the ALPH / VP8 / VP8L chunks (headers included) out of a still WebP file. */
function imageChunks(file: Uint8Array): Uint8Array {
  if (file.length < 16) {
    throw new Error("WebP faylı çox kiçikdir");
  }
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const fourcc = (at: number) =>
    String.fromCharCode(file[at], file[at + 1], file[at + 2], file[at + 3]);

  if (fourcc(0) !== "RIFF" || fourcc(8) !== "WEBP") {
    throw new Error("WebP formatı gözlənilməzdir");
  }

  const parts: Uint8Array[] = [];
  let pos = 12;
  while (pos + 8 <= file.length) {
    const size = view.getUint32(pos + 4, true);
    const total = 8 + size + (size % 2);
    const id = fourcc(pos);
    if (id === "VP8 " || id === "VP8L" || id === "ALPH") {
      parts.push(file.subarray(pos, Math.min(file.length, pos + total)));
    }
    pos += total;
  }

  if (parts.length === 0) {
    throw new Error("WebP bit axını tapılmadı");
  }
  return concat(parts);
}

export type WebpFrame = {
  /** A complete still WebP file. */
  file: Uint8Array;
  durationMs: number;
  /** Frame area inside the canvas; defaults to the whole canvas. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
};

export function buildAnimatedWebp(
  frames: WebpFrame[],
  size: number,
  loop = 0,
): Uint8Array {
  if (frames.length === 0) {
    throw new Error("Animasiya üçün kadr yoxdur");
  }

  const vp8x = chunk("VP8X", [
    // animation flag (0x02), no alpha/ICC/EXIF/XMP
    Uint8Array.of(0x02, 0x00, 0x00, 0x00),
    u24le(size - 1),
    u24le(size - 1),
  ]);

  // Background is fully transparent; loop count 0 means "forever".
  const anim = chunk("ANIM", [Uint8Array.of(0, 0, 0, 0), Uint8Array.of(loop & 0xff, (loop >> 8) & 0xff)]);

  const anmfs = frames.map((frame) => {
    const x = frame.x ?? 0;
    const y = frame.y ?? 0;
    const width = frame.width ?? size;
    const height = frame.height ?? size;

    if (x % 2 !== 0 || y % 2 !== 0) {
      throw new Error("WebP kadr koordinatı cüt olmalıdır");
    }
    if (x + width > size || y + height > size || width < 1 || height < 1) {
      throw new Error("WebP kadrı canvas-dan kənara çıxır");
    }

    const header = concat([
      u24le(x / 2),
      u24le(y / 2),
      u24le(width - 1),
      u24le(height - 1),
      u24le(Math.max(10, Math.round(frame.durationMs))),
      // flags: bit 1 = do not blend, so pixels outside the frame rectangle stay
      Uint8Array.of(0x02),
    ]);
    return chunk("ANMF", [header, imageChunks(frame.file)]);
  });

  // The header includes the "WEBP" fourcc that follows the RIFF size field.
  const payload = concat([ascii("WEBP"), vp8x, anim, ...anmfs]);
  return concat([ascii("RIFF"), u32le(payload.length), payload]);
}
