/**
 * Local check for the parts that can be checked without a phone:
 *  1. ffmpeg turns a generated test video into an animated WebP + Ogg Opus;
 *  2. the WebP carries our EXIF and is 512×512;
 *  3. the patched proto actually writes fields 134 and 26.
 */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { platform as osPlatform, tmpdir } from "node:os";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const DESKTOP = ["darwin", "linux", "win32"].includes(osPlatform());
let ffmpegPath = process.env.FFMPEG_PATH || null;
if (!ffmpegPath && DESKTOP) {
  try {
    ffmpegPath = require("ffmpeg-static");
  } catch {
    ffmpegPath = null;
  }
}
if (!ffmpegPath) {
  console.error("FFmpeg tapılmadı. FFMPEG_PATH təyin et.");
  process.exit(1);
}
import { proto } from "@whiskeysockets/baileys";
import { convertToSoundSticker, describe, MAX_WEBP_BYTES } from "./convert.js";
import { patchSoundStickerProto, readFieldNumbers } from "./proto-patch.js";
import { buildSoundStickerContent } from "./send.js";

const log = (...args) => console.log(...args);
const fail = (message) => {
  console.error(`\n✗ ${message}`);
  process.exitCode = 1;
};

async function makeTestVideo(work) {
  const path = join(work, "test.mp4");
  await new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc2=s=640x360:d=3",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-shortest",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        path,
      ],
      (error, _stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve()),
    );
  });
  return path;
}

/* A tiny protobuf field reader that also returns sub-message payloads. */
function walk(bytes) {
  const fields = [];
  let i = 0;
  const varint = () => {
    let value = 0;
    let shift = 0;
    let byte = 0;
    do {
      byte = bytes[i++];
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  while (i < bytes.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      varint();
      fields.push({ field, wire });
    } else if (wire === 2) {
      const length = varint();
      const payload = bytes.subarray(i, i + length);
      i += length;
      fields.push({ field, wire, payload });
    } else if (wire === 5) {
      i += 4;
      fields.push({ field, wire });
    } else if (wire === 1) {
      i += 8;
      fields.push({ field, wire });
    } else {
      throw new Error(`Naməlum wire type ${wire}`);
    }
  }
  return fields;
}

function nested(bytes, field) {
  const hit = walk(bytes).find((entry) => entry.field === field && entry.wire === 2);
  return hit?.payload ? nested(hit.payload, field) : null;
}

const work = await mkdtemp(join(tmpdir(), "soundsticker-check-"));

try {
  log("1) test videosu yaradılır…");
  const video = await makeTestVideo(work);
  log(`   ✓ ${video}`);

  log("2) webp + səs çevrilir…");
  const sticker = await convertToSoundSticker(video, {
    withSound: true,
    log: (label) => process.stdout.write(`\r   ${label}        `),
  });
  log(
    `\r   ✓ webp ${(sticker.webp.length / 1024).toFixed(0)} KB · ` +
      `ogg ${sticker.ogg ? (sticker.ogg.length / 1024).toFixed(0) + " KB" : "yoxdur"} · ` +
      `${sticker.seconds.toFixed(2)} san · ${sticker.fps} fps · q${sticker.quality}` +
      `${sticker.blur ? ` · yumşaltma ${sticker.blur}` : ""} · ${sticker.attempts} cəhd`,
  );

  if (sticker.webp.length > MAX_WEBP_BYTES) {
    fail("WebP 1 MB-dan böyükdür");
  }
  const riff = sticker.webp.toString("ascii", 0, 4);
  const webpType = sticker.webp.toString("ascii", 8, 12);
  if (riff !== "RIFF" || webpType !== "WEBP") {
    fail("WebP RIFF başlığı səhvdir");
  }
  const hasExif = walkWebpChunks(sticker.webp).some((chunk) => chunk.fourcc === "EXIF");
  log(`   ${hasExif ? "✓" : "✗"} EXIF chunk ${hasExif ? "var" : "yoxdur"}`);
  if (!hasExif) {
    fail("EXIF chunk yazılmadı");
  }

  if (sticker.ogg) {
    const oggMagic = sticker.ogg.toString("ascii", 0, 4);
    log(`   ${oggMagic === "OggS" ? "✓" : "✗"} audio OggS başlığı`);
    if (oggMagic !== "OggS") {
      fail("Ogg başlığı səhvdir");
    }
  }

  const chunks = walkWebpChunks(sticker.webp);
  const anim = chunks.find((chunk) => chunk.fourcc === "ANIM");
  log(`   ${anim ? "✓" : "✗"} animasiya (ANIM) ${anim ? "var" : "yoxdur"}`);
  if (!anim) {
    fail("WebP animasiyalı deyil (ANIM chunk yoxdur)");
  }

  const vp8x = chunks.find((chunk) => chunk.fourcc === "VP8X");
  if (vp8x) {
    const at = sticker.webp.indexOf("VP8X") + 8;
    const width = sticker.webp.readUIntLE(at + 4, 3) + 1;
    const height = sticker.webp.readUIntLE(at + 7, 3) + 1;
    const hasSound = (sticker.webp[at] & 0x08) !== 0;
    log(`   ✓ ${width}×${height} · EXIF bayrağı ${hasSound ? "açıq" : "bağlı"}`);
    if (width !== 512 || height !== 512) {
      fail(`Ölçü 512×512 deyil: ${width}×${height}`);
    }
  } else {
    fail("VP8X chunk yoxdur");
  }

  if (sticker.ogg) {
    const info = await describe(join(tmpdir(), "soundsticker-last.ogg"));
    const audioStream = info.streams.find((stream) => stream.codec_name === "opus");
    log(
      `   ${audioStream?.channels === 1 ? "✓" : "✗"} ` +
        `${audioStream ? `${audioStream.channels} kanal · ${audioStream.sample_rate} Hz · ${audioStream.codec_name}` : "səs axını tapılmadı"}`,
    );
    if (!audioStream) {
      fail("Ogg içində Opus axını yoxdur");
    } else if (audioStream.channels !== 1) {
      fail(`Audio mono deyil: ${audioStream.channels} kanal`);
    }
  }

  log("3) protobuf sahələri yoxlanılır…");
  patchSoundStickerProto(proto);
  const content = buildSoundStickerContent({
    stickerMessage: { url: "https://example.invalid/s.webp", fileLength: 1234 },
    audioMessage: { url: "https://example.invalid/s.ogg", fileLength: 567, mimetype: "audio/ogg; codecs=opus" },
    seconds: 3,
  });
  const encoded = proto.Message.encode(content).finish();
  const top = walk(encoded);
  const wrapper = top.find((entry) => entry.field === 134);
  if (!wrapper?.payload) {
    fail("Mesajda 134 (audioStickerMessage) sahəsi yoxdur");
  } else {
    const inner = walk(wrapper.payload).find((entry) => entry.field === 1);
    const stickerField = inner?.payload ? walk(inner.payload).find((entry) => entry.field === 26) : null;
    const audioField = stickerField?.payload ? walk(stickerField.payload).find((entry) => entry.field === 26) : null;
    if (!audioField) {
      fail("Stiker mesajında 26 (audioMessage) sahəsi yoxdur");
    } else {
      log(`   ✓ 134 → 1 → 26 (sticker) → 26 (audio) zənciri var · ${encoded.length} bayt`);
    }
  }

  const sentWrapper = proto.Message.encode({
    deviceSentMessage: {
      destinationJid: "1@s.whatsapp.net",
      message: content,
    },
  }).finish();
  // Baileys wraps outgoing messages in Message.deviceSentMessage (field 31).
  const deviceSent = walk(sentWrapper).find((entry) => entry.field === 31 && entry.wire === 2);
  const innerMessage = deviceSent?.payload
    ? walk(deviceSent.payload).find((entry) => entry.field === 2 && entry.wire === 2)
    : null;
  const nestedFields = innerMessage?.payload
    ? walk(innerMessage.payload).map((entry) => entry.field)
    : [];
  log(
    `   ${nestedFields.includes(134) ? "✓" : "✗"} relayMessage zərfi (deviceSentMessage) içində 134 qalır`,
  );
  if (!nestedFields.includes(134)) {
    fail("deviceSentMessage zərfində 134 itib");
  }

  const plain = proto.Message.encode(
    buildSoundStickerContent({ stickerMessage: { url: "x", fileLength: 1 }, audioMessage: null }),
  ).finish();
  const plainTop = walk(plain).map((entry) => entry.field);
  log(`   ${plainTop.includes(26) && !plainTop.includes(134) ? "✓" : "✗"} səssiz stiker sadə 26 sahəsi ilə gedir`);

  log("\nNəticə: " + (process.exitCode ? "bəzi yoxlamalar uğursuz oldu" : "bütün yoxlamalar keçdi ✨"));
} catch (error) {
  fail(error?.stack || error?.message || String(error));
} finally {
  await rm(work, { recursive: true, force: true });
}

function walkWebpChunks(buffer) {
  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    chunks.push({ fourcc, size });
    offset += 8 + size + (size % 2);
  }
  return chunks;
}
