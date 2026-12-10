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
    "-show_entries", "format=duration:stream=codec_type,avg_frame_rate",
    "-of", "json",
    file,
  ]);
  const data = JSON.parse(out);
  const duration = Number(data?.format?.duration) || 0;
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  const video = streams.find((s) => s.codec_type === "video");
  const [num, den] = String(video?.avg_frame_rate || "").split("/").map(Number);
  const fps = num > 0 && den > 0 ? num / den : 0;
  return {
    duration,
    fps,
    hasVideo: Boolean(video),
    hasAudio: streams.some((s) => s.codec_type === "audio"),
  };
}

// Frames are encoded against the previous canvas: libwebp stores each frame as
// the changed rectangle and relies on its own blend/dispose flags. We never
// touch those flags or drop the per-frame alpha, because that changes how every
// frame after the first one is decoded (measured: 30-40% of all pixels moved by
// more than 25 levels, which shows up as frozen, blocky stickers on the phone).
async function encodeWebp(input, out, { seconds, fps, quality, blur = 0 }) {
  // A little softening before the downscale is the single best defence against
  // hard 16x16 blocks. WebP then spends its small budget on smooth gradients
  // instead of blocky edges. Measured on a 720p 10 s clip: quality 16 with
  // blur 1.3 gives no visible blocks at 489 KB, while quality 1 without blur
  // fits the same budget but is covered in blocks.
  const soften = blur > 0 ? `gblur=sigma=${blur.toFixed(2)},` : "";
  await run(FFMPEG, [
    "-y", "-v", "error",
    "-i", input,
    "-t", seconds.toFixed(2),
    "-an",
    "-vf",
    `fps=${fps},${soften}scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:` +
      `flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE},format=yuv420p,setpts=PTS-STARTPTS`,
    "-c:v", "libwebp_anim",
    "-lossless", "0",
    "-preset", "picture",
    "-q:v", String(quality),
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
    "-b:a", "48k",
    "-ac", "1",
    "-ar", "48000",
    "-vbr", "on",
    "-application", "audio",
    out,
  ]);
}

// Budget policy for a full-length sticker.
//
// 495 KB over 10 s is ~400 kbit/s for 512x512. That is far below what a video
// needs, so the encoder cannot win by encoder settings alone: WebP always
// writes a full frame here. What we can control is how the lost detail looks.
//   * Fewer frames = more bytes per frame. But under ~8 fps motion stutters.
//   * Lower quality = 16x16 blocks ("hard pixelation").
//   * A little pre-softening = smooth, no blocks, same budget (measured ~0.5x
//     size at the same quality). This is the best trade and the default.
//
// So: keep the whole clip, pick the quality that fits, and add only as much
// softening as needed to stay above SMOOTH_QUALITY. Fall back to a lower frame
// rate only if even heavy softening is not enough.
const SMOOTH_QUALITY = Number(process.env.SMOOTH_QUALITY) > 0 ? Number(process.env.SMOOTH_QUALITY) : 18;
const FPS_FLOOR = 8; // below this motion looks like a slideshow
const MIN_SECONDS = MAX_SECONDS; // keep the whole clip unless nothing else fits
const MAX_QUALITY = 90;
// 15 fps is the target. Measured at a fixed 495 KB budget on 10 s clips:
//   12 fps q16 SSIM 0.932 | 12 fps + soft 0.8 q26 SSIM 0.936
//   15 fps + soft 1.3 q18 SSIM 0.926 | 20 fps + soft 2.8 q20 SSIM 0.907
// So 15 fps costs about 1% structure and gains 25% more frames. Above 15 the
// picture gets soft fast, so 15 is the default ceiling.
const FPS_CEILING = Number(process.env.FPS_CEILING) > 0
  ? Math.max(1, Math.min(30, Math.round(Number(process.env.FPS_CEILING))))
  : 15;
const FPS_LEVELS = [30, 24, 20, 15, 12, 10, 8, 6];
const BLUR_LEVELS = [0, 0.6, 1.0, 1.3, 2.0, 2.8, 4.0, 5.5];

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
    qualityFloor = SMOOTH_QUALITY,
    minSeconds = MIN_SECONDS,
    fpsFloor = FPS_FLOOR,
    log = () => {},
  } = options;

  const info = await probe(input);
  if (!info.hasVideo) {
    throw new Error("Faylda video yoxdur");
  }
  const requestedSeconds = Math.max(0.5, Math.min(maxSeconds, info.duration || maxSeconds));
  const shortestSeconds = Math.max(0.5, Math.min(minSeconds, requestedSeconds));
  const smoothQuality = Math.max(1, Math.min(MAX_QUALITY, Math.round(qualityFloor)));
  const floorFps = Math.max(1, Math.min(30, Math.round(fpsFloor)));

  const work = await mkdtemp(join(tmpdir(), "soundsticker-"));
  const webpPath = join(work, "sticker.webp");
  const oggPath = join(work, "sound.ogg");

  try {
    let attempts = 0;
    const encode = async (seconds, fps, quality, blur) => {
      attempts += 1;
      log(
        `webp ${seconds.toFixed(1)}s · ${fps} fps · q${quality}${blur > 0 ? ` · yumşaltma ${blur}` : ""}`,
      );
      await encodeWebp(input, webpPath, { seconds, fps, quality, blur });
      return readFile(webpPath);
    };
    const fits = (buf) => buf.length <= MAX_WEBP_BYTES;
    const bytesAt = async (seconds, fps, quality, blur) =>
      (await encode(seconds, fps, quality, blur)).length;

    // On a fixed frame set WebP size grows almost linearly with the quality
    // index (measured: 440 KB at q1, 756 KB at q8, 1702 KB at q25 for a 10 s
    // 720p clip). Two probes give the slope, so one encode lands on budget
    // instead of a long bisection. That keeps the bot fast on a phone.
    const fitAt = async (seconds, fps, blur) => {
      const small = await bytesAt(seconds, fps, 4, blur);
      if (small > MAX_WEBP_BYTES) return null;
      const large = await bytesAt(seconds, fps, 40, blur);
      const slope = (large - small) / 36;
      let q = slope > 0 ? Math.round(4 + (MAX_WEBP_BYTES - small) / slope) : MAX_QUALITY;
      q = Math.max(1, Math.min(MAX_QUALITY, q));
      let buf = await encode(seconds, fps, q, blur);
      if (buf.length > MAX_WEBP_BYTES) {
        const drop = Math.max(2, Math.ceil((buf.length - MAX_WEBP_BYTES) / Math.max(1, slope)));
        q = Math.max(1, q - drop);
        buf = await encode(seconds, fps, q, blur);
      }
      return { q, buf, small, slope };
    };

    // Pick the frame rate first: the highest rate whose frames fit the budget at
    // the quality floor with only mild softening. One encode per probe keeps
    // this fast on a phone, and it gives the most frames the budget can carry
    // without hard blocks. The leftover budget then goes into quality.
    const sourceFps = info.fps ? Math.round(info.fps) : FPS_CEILING;
    const startFps = Math.max(1, Math.min(FPS_CEILING, Math.max(floorFps, sourceFps)));
    const fpsCandidates = [...new Set([startFps, 12, 10, floorFps])]
      .filter((value) => value >= 1 && value <= startFps)
      .sort((a, b) => b - a);
    const MILD_BLURS = [0, 0.6, 1.3];

    let seconds = requestedSeconds;
    let choice = null;
    for (let i = 0; i < fpsCandidates.length; i += 1) {
      const fps = fpsCandidates[i];
      let lastSize = 0;
      for (const blur of MILD_BLURS) {
        lastSize = await bytesAt(seconds, fps, smoothQuality, blur);
        if (lastSize <= MAX_WEBP_BYTES) {
          choice = { fps, blur };
          break;
        }
      }
      if (choice) break;
      // Frame count drives size almost linearly, so skip the rates that cannot
      // fit even with mild softening instead of probing them all.
      while (
        i + 1 < fpsCandidates.length &&
        fpsCandidates[i + 1] > (fps * MAX_WEBP_BYTES) / lastSize
      ) {
        i += 1;
      }
    }

    let picked = null;
    if (choice) {
      const res = await fitAt(seconds, choice.fps, choice.blur);
      if (res) picked = { ...choice, ...res };
    }

    // Still too big at the floor even with mild softening: soften harder at the
    // lowest allowed frame rate before giving up frames.
    if (!picked) {
      const lowFps = fpsCandidates[fpsCandidates.length - 1] || floorFps;
      for (const blur of BLUR_LEVELS.filter((value) => value > 1.3)) {
        const res = await fitAt(seconds, lowFps, blur);
        if (res) {
          picked = { fps: lowFps, blur, ...res };
          break;
        }
      }
    }

    // Still too big: keep the whole clip but drop below the frame-rate floor
    // (4-5 fps) instead of cutting it. A slow mosaic beats a missing half.
    if (!picked) {
      const heavy = BLUR_LEVELS[BLUR_LEVELS.length - 1];
      for (const fps of [5, 4, 3]) {
        const res = await fitAt(seconds, fps, heavy);
        if (res) {
          picked = { fps, blur: heavy, ...res };
          break;
        }
      }
    }

    // Nothing fits at the full length even with heavy softening: shorten the
    // clip (only down to minSeconds) as a last resort.
    if (!picked) {
      const lowFps = fpsCandidates[fpsCandidates.length - 1] || 6;
      let lo = shortestSeconds;
      let hi = requestedSeconds;
      for (let step = 0; step < 4 && lo < hi; step += 1) {
        const mid = (lo + hi) / 2;
        const res = await fitAt(mid, lowFps, 2.0);
        if (res) {
          picked = { fps: lowFps, blur: 2.0, ...res };
          seconds = mid;
          lo = mid;
        } else {
          hi = mid;
        }
      }
      if (!picked) {
        // Absolute safety net: shortest allowed clip, 1 fps, quality 1.
        seconds = shortestSeconds;
        picked = { fps: 1, blur: 2.6, q: 1, buf: await encode(seconds, 1, 1, 2.6) };
      }
    }

    let { fps: bestFps, q: bestQ, buf: bestBuf, blur: bestBlur } = picked;

    // Spend the last bytes on extra frames, keeping the same quality. A nearly
    // full budget cannot buy a whole frame, so skip the extra encodes then.
    const slack = MAX_WEBP_BYTES - bestBuf.length;
    const perFrame = bestBuf.length / Math.max(1, bestFps * seconds);
    const extraFps = FPS_LEVELS.filter((value) => {
      const extraFrames = (value - bestFps) * seconds;
      return extraFrames > 0 && extraFrames * perFrame * 1.1 <= slack;
    }).sort((a, b) => a - b);
    for (const candidate of extraFps) {
      const buf = await encode(seconds, candidate, bestQ, bestBlur);
      if (fits(buf)) {
        bestFps = candidate;
        bestBuf = buf;
      } else {
        break;
      }
    }

    seconds = Number(seconds.toFixed(2));

    // 4) Audio is encoded only for the final length. Its hash goes into EXIF.
    let ogg = null;
    let soundSha256 = null;
    const audioSeconds = Math.min(seconds, MAX_AUDIO_SECONDS);
    if (withSound && info.hasAudio) {
      await encodeAudio(input, work, oggPath, audioSeconds);
      ogg = await readFile(oggPath);
      soundSha256 = createHash("sha256").update(ogg).digest("base64");
    }
    const exif = buildStickerExif({ pack, author, emojis, soundSha256 });
    const webp = injectWebpExif(bestBuf, exif, {
      width: STICKER_SIZE,
      height: STICKER_SIZE,
    });
    const used = { fps: bestFps, quality: bestQ, blur: bestBlur };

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
      blur: used.blur,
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
