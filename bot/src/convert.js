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

// The sticker frame is a full opaque black card with the video on top, so the
// alpha plane is 100% opaque everywhere. libwebp still writes a ~200 B ALPH
// chunk per frame (~4% of the budget) and marks every frame blend-ON, which is
// what makes the client composite frames (grey blocks around moving edges).
// We ask for yuv420p, and injectWebpExif drops the opaque alpha from the file.
async function encodeWebp(input, out, { seconds, fps, quality }) {
  await run(FFMPEG, [
    "-y", "-v", "error",
    "-i", input,
    "-t", seconds.toFixed(2),
    "-an",
    "-vf",
    `fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:` +
      `flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE},format=yuv420p,setpts=PTS-STARTPTS`,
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

// Quality-first policy: a sharper sticker reads far better than a smoother one,
// so we pick the best quality that fits at a comfortable frame rate, and only
// then spend the leftover budget on extra frames.
const FPS_FLOOR = 10; // below this the motion is visibly choppy
const FPS_LEVELS = [30, 25, 24, 20, 18, 16, 15, 12, 11, 10];
// Used only when even q=1 does not fit at FPS_FLOOR.
const LOW_FPS_LEVELS = [8, 6, 5, 4, 3, 2, 1];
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

    const exif = buildStickerExif({ pack, author, emojis, soundSha256 });
    const encode = async (fps, quality) => {
      attempts += 1;
      log(`webp ${seconds}s · ${fps} fps · q${quality}`);
      await encodeWebp(input, webpPath, { seconds, fps, quality });
      const raw = await readFile(webpPath);
      return injectWebpExif(raw, exif, {
        width: STICKER_SIZE,
        height: STICKER_SIZE,
        dropAlpha: true,
      });
    };
    const fits = (buf) => buf.length <= MAX_WEBP_BYTES;

    // 1) Highest quality that still fits at FPS_FLOOR.
    let lo = 1;
    let hi = MAX_QUALITY;
    let bestQ = 0;
    let bestBuf = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const buf = await encode(FPS_FLOOR, mid);
      if (fits(buf)) {
        bestQ = mid;
        bestBuf = buf;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestQ >= 1) {
      // 2) Spend what is left on frames: raise FPS at that quality. Size only
      // grows with FPS, so binary search the highest level that still fits.
      const higher = FPS_LEVELS.filter((fps) => fps > FPS_FLOOR).reverse();
      let bestFps = FPS_FLOOR;
      let loF = 0;
      let hiF = higher.length - 1;
      while (loF <= hiF) {
        const mid = Math.floor((loF + hiF) / 2);
        const buf = await encode(higher[mid], bestQ);
        if (fits(buf)) {
          bestFps = higher[mid];
          bestBuf = buf;
          loF = mid + 1;
        } else {
          hiF = mid - 1;
        }
      }
      webp = bestBuf;
      used = { fps: bestFps, quality: bestQ };
    } else {
      // 3) Even q=1 is too big at FPS_FLOOR (long, busy footage): fall back to
      // the frame rate, keeping the highest FPS that fits and the best quality
      // within it, so quality never drops below what the old policy produced.
      outer: for (const fps of LOW_FPS_LEVELS) {
        const low = await encode(fps, 1);
        if (!fits(low)) continue;
        let lo = 1;
        let hi = MAX_QUALITY;
        let fq = 1;
        let fbuf = low;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const buf = await encode(fps, mid);
          if (fits(buf)) {
            fq = mid;
            fbuf = buf;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        webp = fbuf;
        used = { fps, quality: fq };
        break outer;
      }
    }

    if (!webp) {
      // Safety net: 1 fps / q1 always fits.
      webp = await encode(1, 1);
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
