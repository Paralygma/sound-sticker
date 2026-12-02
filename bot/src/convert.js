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
  let seconds = Math.max(
    0.5,
    Math.min(maxSeconds, info.duration || maxSeconds, info.duration ? info.duration : maxSeconds),
  );

  const work = await mkdtemp(join(tmpdir(), "soundsticker-"));
  const webpPath = join(work, "sticker.webp");
  const oggPath = join(work, "sound.ogg");

  try {
    let webp = null;
    let used = { fps: 30, quality: 90 };
    let attempts = 0;
    const ladder = [
      { fps: 30, quality: 90 },
      { fps: 30, quality: 75 },
      { fps: 30, quality: 60 },
      { fps: 30, quality: 45 },
      { fps: 30, quality: 30 },
      { fps: 30, quality: 20 },
      { fps: 30, quality: 12 },
      { fps: 30, quality: 8 },
      { fps: 25, quality: 85 },
      { fps: 25, quality: 70 },
      { fps: 25, quality: 55 },
      { fps: 25, quality: 40 },
      { fps: 25, quality: 28 },
      { fps: 25, quality: 18 },
      { fps: 25, quality: 10 },
      { fps: 25, quality: 6 },
    ];

    // If full duration cannot fit even at lowest quality, shorten the animation
    // (fps stays >= 25) until it fits under the WhatsApp limit.
    const durationCandidates = [];
    for (let d = seconds; d >= 2; d = Math.max(2, d - 2)) {
      const r = Math.round(d * 10) / 10;
      if (!durationCandidates.includes(r)) durationCandidates.push(r);
      if (d <= 2) break;
    }

    const lowest = { fps: 25, quality: 6 };
    let fitDuration = null;
    for (const dur of durationCandidates) {
      if (dur < seconds) {
        log(`müddət qısaldılır: ${dur}s`);
      }
      attempts += 1;
      log(`yoxlanır ${dur}s · ${lowest.fps} fps · q${lowest.quality}`);
      await encodeWebp(input, webpPath, { seconds: dur, ...lowest });
      const rawLow = await readFile(webpPath);
      const lowWebp = injectWebpExif(
        rawLow,
        buildStickerExif({ pack, author, emojis }),
        { width: STICKER_SIZE, height: STICKER_SIZE },
      );
      if (lowWebp.length <= MAX_WEBP_BYTES) {
        fitDuration = dur;
        break;
      }
    }

    if (fitDuration === null) {
      throw new Error(
        `Stiker həcmi limiti aşdı: ${(webp?.length || 0) / 1024 | 0} KB > ${(MAX_WEBP_BYTES / 1024).toFixed(0)} KB`,
      );
    }

    seconds = fitDuration;
    webp = null;
    let fit = false;
    for (const step of ladder) {
      attempts += 1;
      log(`webp ${seconds}s · ${step.fps} fps · q${step.quality}`);
      await encodeWebp(input, webpPath, { seconds, ...step });
      const raw = await readFile(webpPath);
      webp = injectWebpExif(
        raw,
        buildStickerExif({ pack, author, emojis }),
        { width: STICKER_SIZE, height: STICKER_SIZE },
      );
      used = step;
      if (webp.length <= MAX_WEBP_BYTES) {
        fit = true;
        break;
      }
    }

    if (!fit || webp.length > MAX_WEBP_BYTES) {
      throw new Error(
        `Stiker həcmi limiti aşdı: ${(webp.length / 1024).toFixed(0)} KB > ${(MAX_WEBP_BYTES / 1024).toFixed(0)} KB`,
      );
    }

    const audioSeconds = Math.min(seconds, MAX_AUDIO_SECONDS);
    let ogg = null;
    let soundSha256 = null;
    if (withSound && info.hasAudio) {
      await encodeAudio(input, work, oggPath, audioSeconds);
      ogg = await readFile(oggPath);
      soundSha256 = createHash("sha256").update(ogg).digest("base64");
      // Re-stamp EXIF now that we know the audio hash (WhatsApp checks it).
      webp = injectWebpExif(
        webp,
        buildStickerExif({ pack, author, emojis, soundSha256 }),
        { width: STICKER_SIZE, height: STICKER_SIZE },
      );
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
