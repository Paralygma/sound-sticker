/**
 * Injects the EXIF chunk WhatsApp expects on a sticker WebP.
 * The client reads sticker-pack-id / name / publisher from there; without it
 * the file is still shown, but the pack metadata is lost.
 */

const TIFF_HEADER = Buffer.from([
  0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
  0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
]);

const EXIF_FLAG = 0x08;
const ALPHA_FLAG = 0x10;
const ANIM_FLAG = 0x02;

export function buildStickerExif({ pack, author, packId = "com.paralygma.soundsticker", emojis = [""], soundSha256 = null }) {
  const obj = {
    "sticker-pack-id": packId,
    "sticker-pack-name": pack,
    "sticker-pack-publisher": author,
    emojis,
  };
  if (soundSha256) {
    obj["sound-sha256"] = soundSha256;
  }
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from(TIFF_HEADER);
  header.writeUInt32LE(json.length, 14);
  return Buffer.concat([header, json]);
}

/** A frame inside ANMF can carry its own ALPH chunk after the 16-byte header. */
function frameHasAlpha({ fourcc, payload }) {
  if (fourcc !== "ANMF" || payload.length < 24) return false;
  let offset = 16;
  while (offset + 8 <= payload.length) {
    const nested = payload.toString("ascii", offset, offset + 4);
    if (nested === "ALPH") return true;
    const size = payload.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  return false;
}

function riffChunk(fourcc, payload) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, "ascii");
  header.writeUInt32LE(payload.length, 4);
  const pad = payload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  return Buffer.concat([header, payload, pad]);
}

function vp8xChunk({ width, height, hasAlpha, hasAnim }) {
  const payload = Buffer.alloc(10);
  payload[0] = EXIF_FLAG | (hasAlpha ? ALPHA_FLAG : 0) | (hasAnim ? ANIM_FLAG : 0);
  payload.writeUIntLE(Math.max(1, width) - 1, 4, 3);
  payload.writeUIntLE(Math.max(1, height) - 1, 7, 3);
  return riffChunk("VP8X", payload);
}

/** Rebuilds an ANMF payload without its (fully opaque) ALPH sub-chunk. */
function stripFrameAlpha(payload) {
  const header = payload.subarray(0, 16);
  const body = [];
  let offset = 16;
  while (offset + 8 <= payload.length) {
    const fourcc = payload.toString("ascii", offset, offset + 4);
    const size = payload.readUInt32LE(offset + 4);
    if (fourcc !== "ALPH") {
      body.push(riffChunk(fourcc, payload.subarray(offset + 8, offset + 8 + size)));
    }
    offset += 8 + size + (size % 2);
  }
  const next = Buffer.concat([header, ...body]);
  // Bit 1 is "do not blend" (set means blend off), bit 0 is disposal.
  next[15] = (next[15] | 0x02) & ~0x01;
  return next;
}

/**
 * Rewrites a WebP (animated or still) so it carries our EXIF chunk.
 *
 * `dropAlpha` is for the bot pipeline, which always encodes yuv420p: libwebp
 * still writes a fully opaque ALPH sub-chunk per frame (~200 B each, ~4% of the
 * sticker budget) and asks the client to blend every frame over the previous
 * one. Dropping it is lossless for an opaque video and keeps the client on the
 * plain opaque path, so no blend can ghost moving edges.
 */
export function injectWebpExif(
  webp,
  exif,
  { width = 512, height = 512, dropAlpha = false } = {},
) {
  if (
    webp.length < 12 ||
    webp.toString("ascii", 0, 4) !== "RIFF" ||
    webp.toString("ascii", 8, 12) !== "WEBP"
  ) {
    throw new Error("WebP faylı deyil (RIFF/WEBP başlığı yoxdur)");
  }

  const items = [];
  let offset = 12;

  while (offset + 8 <= webp.length) {
    const fourcc = webp.toString("ascii", offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > webp.length) {
      throw new Error(`WebP "${fourcc}" bloku kəsilmişdir`);
    }
    if (fourcc !== "EXIF") {
      items.push({ fourcc, payload: Buffer.from(webp.subarray(start, end)) });
    }
    offset = end + (size % 2);
  }

  const hasVp8x = items.some((item) => item.fourcc === "VP8X");
  const hasAnim = items.some((item) => item.fourcc === "ANIM");
  const hasAlpha =
    !dropAlpha && items.some((item) => item.fourcc === "ALPH" || frameHasAlpha(item));

  // Without alpha the sticker is a plain opaque card: clear the VP8X alpha flag
  // and tell the client not to blend, instead of compositing each frame over
  // the previous one (that is what ghosts grey blocks around moving edges).
  const chunks = items.map(({ fourcc, payload }) => {
    if (fourcc === "VP8X") {
      payload[0] |= EXIF_FLAG;
      if (!hasAlpha) payload[0] &= ~ALPHA_FLAG;
    } else if (fourcc === "ANMF" && !hasAlpha && payload.length >= 16) {
      payload = dropAlpha ? stripFrameAlpha(payload) : Buffer.from(payload);
      payload[15] = (payload[15] | 0x02) & ~0x01;
    }
    return riffChunk(fourcc, payload);
  });

  if (!hasVp8x) {
    chunks.unshift(vp8xChunk({ width, height, hasAlpha, hasAnim }));
  }
  chunks.push(riffChunk("EXIF", exif));

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([header, body]);
}
