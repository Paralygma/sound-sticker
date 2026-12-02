import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { platform as osPlatform, tmpdir } from "node:os";
import { join } from "node:path";
import { buildStickerExif, injectWebpExif } from "./exif.js";

// ffmpeg-static / ffprobe-static yalnız desktop platformları dəstəkləyir.
// ffprobe-static dəstəklənməyən platformada require() zamanı process.exit(1) çağırır,
// ona görə Termux/Android-də onu ümumiyyətlə require etmirik; sistem ffmpeg
// FFMPEG_PATH / FFPROBE_PATH env ilə göstərilir.
const DESKTOP = ["darwin", "linux", "win32"].includes(osPlatform());
const require = createRequire(import.meta.url);
let bundledFfmpeg = null;
let bundledFfprobe = null;
if (DESKTOP && !process.env.FFMPEG_PATH) {
  try {
    bundledFfmpeg = require("ffmpeg-static");
  } catch {
    bundledFfmpeg = null;
  }
}
if (DESKTOP && !process.env.FFPROBE_PATH) {
  try {
    bundledFfprobe = require("ffprobe-static")?.path ?? null;
  } catch {
    bundledFfprobe = null;
  }
}

const FFMPEG = process.env.FFMPEG_PATH || bundledFfmpeg || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || bundledFfprobe || "ffprobe";

/** The binaries conversion actually uses (bundled, env override, or PATH). */
export const FFMPEG_PATH = FFMPEG;
export const FFPROBE_PATH = FFPROBE;


export const STICKER_SIZE = 512;
export const MAX_WEBP_BYTES = 495 * 1024;
export const MAX_SECONDS = 10;
export const MAX_AUDIO_SECONDS = 9.9;

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`${error.message}\n${String(stderr).slice(-800)}`));
        return;
      }
      resolve(String(stdout));
    });
  });
}

export async function probe(file) {
  const out = await run(FFPROBE, [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type",
    "-of", "json",
    file,
  ]);
  const data = JSON.parse(out);
  const duration = Number(data?.format?.duration) || 0;
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  return {
    duration,
    hasVideo: streams.some((s) => s.codec_type === "video"),
    hasAudio: streams.some((s) => s.codec_type === "audio"),
  };
}

async function encodeWebp(input, out, { seconds, fps, quality }) {
  await run(FFMPEG, [
    "-y", "-v", "error",
    "-i", input,
    "-t", seconds.toFixed(2),
    "-an",
    "-vf",
    `fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:` +
      `flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE},format=yuva420p,setpts=PTS-STARTPTS`,
    "-c:v", "libwebp_anim",
    "-lossless", "0",
    "-preset", "picture",
    "-q:v", String(quality),
    "-compression_level", "6",
    "-cr_threshold", "0",
    "-loop", "0",
    out,
  ]);
}

/** Two passes: WhatsApp mobile is picky and drops single-pass mono audio. */
async function encodeAudio(input, work, out, seconds) {
  const mid = join(work, "audio-pass1.ogg");
  await run(FFMPEG, [
    "-y", "-v", "error",
    "-i", input,
    "-t", seconds.toFixed(2),
    "-vn",
    "-c:a", "libopus",
    "-b:a", "64k",
    "-ac", "2",
    "-ar", "48000",
    "-vbr", "on",
    "-application", "audio",
    mid,
  ]);
  await run(FFMPEG, [
    "-y", "-v", "error",
    "-i", mid,
    "-c:a", "libopus",
    "-b:a", "32k",
    "-ac", "1",
    "-ar", "48000",
    "-vbr", "on",
    "-application", "voip",
    out,
  ]);
}

// FPS levels to try, high to low. For each, we first check whether even q=1
// fits; if not, that FPS can never fit and we move down. Otherwise binary
// search the highest quality that still fits (prioritising FPS over quality).
const FPS_LEVELS = [30, 25, 24, 20, 18, 16, 15, 12, 10, 9, 8, 6, 5, 4, 3, 2, 1];
const MAX_QUALITY = 90;

/**
 * Turns any video file into the two halves of a WhatsApp sound sticker.
 * @returns {Promise<{webp: Buffer, ogg: Buffer|null, seconds: number, fps: number, quality: number, attempts: number}>}
 */
export async function convertToSoundSticker(input, options = {}) {
  const {
    maxSeconds = MAX_SECONDS,
    withSound = true,
    pack = "Sound Sticker",
    author = "paralygma",
    emojis = ["🎵"],
    log = () => {},
  } = options;

  const info = await probe(input);
  if (!info.hasVideo) {
    throw new Error("Faylda video yoxdur");
  }
  const seconds = Math.max(
    0.5,
    Math.min(maxSeconds, info.duration || maxSeconds, info.duration ? info.duration : maxSeconds),
  );

  const work = await mkdtemp(join(tmpdir(), "soundsticker-"));
  const webpPath = join(work, "sticker.webp");
  const oggPath = join(work, "sound.ogg");

  try {
    // Encode audio first so its sha256 can be embedded into the WebP EXIF
    // in a single pass (avoids a re-stamp that could push us back over budget).
    let ogg = null;
    let soundSha256 = null;
    const audioSeconds = Math.min(seconds, MAX_AUDIO_SECONDS);
    if (withSound && info.hasAudio) {
      await encodeAudio(input, work, oggPath, audioSeconds);
      ogg = await readFile(oggPath);
      soundSha256 = createHash("sha256").update(ogg).digest("base64");
    }

    let webp = null;
    let used = { fps: 1, quality: 1 };
    let attempts = 0;

    outer: for (const fps of FPS_LEVELS) {
      // 1) Can this FPS fit at all (q=1)?
      attempts += 1;
      log(`webp ${seconds}s · ${fps} fps · q1 (yoxlama)`);
      await encodeWebp(input, webpPath, { seconds, fps, quality: 1 });
      let raw = await readFile(webpPath);
      let candidate = injectWebpExif(
        raw,
        buildStickerExif({ pack, author, emojis, soundSha256 }),
        { width: STICKER_SIZE, height: STICKER_SIZE },
      );
      if (candidate.length > MAX_WEBP_BYTES) {
        // Even the lowest quality is too big at this FPS → drop FPS.
        continue;
      }

      // 2) Binary search the highest quality that still fits.
      let lo = 1;
      let hi = MAX_QUALITY;
      let bestQ = 1;
      let bestBuf = candidate;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        attempts += 1;
        log(`webp ${seconds}s · ${fps} fps · q${mid}`);
        await encodeWebp(input, webpPath, { seconds, fps, quality: mid });
        raw = await readFile(webpPath);
        candidate = injectWebpExif(
          raw,
          buildStickerExif({ pack, author, emojis, soundSha256 }),
          { width: STICKER_SIZE, height: STICKER_SIZE },
        );
        if (candidate.length <= MAX_WEBP_BYTES) {
          bestQ = mid;
          bestBuf = candidate;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      webp = bestBuf;
      used = { fps, quality: bestQ };
      break outer;
    }

    // Safety net: should never be reached because 1 fps / q1 always fits.
    if (!webp) {
      attempts += 1;
      log(`webp ${seconds}s · 1 fps · q1 (son cəhd)`);
      await encodeWebp(input, webpPath, { seconds, fps: 1, quality: 1 });
      const raw = await readFile(webpPath);
      webp = injectWebpExif(
        raw,
        buildStickerExif({ pack, author, emojis, soundSha256 }),
        { width: STICKER_SIZE, height: STICKER_SIZE },
      );
      used = { fps: 1, quality: 1 };
    }

    // Persist the last good pair for debugging.
    await writeFile(join(tmpdir(), "soundsticker-last.webp"), webp);
    if (ogg) {
      await writeFile(join(tmpdir(), "soundsticker-last.ogg"), ogg);
    }

    return {
      webp,
      ogg,
      seconds: Math.min(seconds, Number((info.duration || seconds).toFixed(2))),
      audioSeconds,
      fps: used.fps,
      quality: used.quality,
      attempts,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function describe(file) {
  const out = await run(FFPROBE, [
    "-v", "error",
    "-show_entries", "stream=codec_name,channels,sample_rate,width,height:format=duration,format_name",
    "-of", "json",
    file,
  ]);
  return JSON.parse(out);
}
