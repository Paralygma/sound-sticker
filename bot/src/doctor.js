import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import "dotenv/config";
import {
  FFMPEG_PATH,
  FFPROBE_PATH,
  MAX_WEBP_BYTES,
  convertToSoundSticker,
  describe,
} from "./convert.js";

const run = promisify(execFile);

const FFMPEG = FFMPEG_PATH;
const FFPROBE = FFPROBE_PATH;
const AUTH_DIR = process.env.AUTH_DIR || "auth";

const results = [];

function report(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

function firstLine(value) {
  return String(value).split("\n").find((line) => line.trim()) || "";
}

async function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  report("Node.js >= 20", major >= 20, `v${process.versions.node}`);
}

async function checkFfmpeg() {
  let version = "";
  try {
    const { stdout } = await run(FFMPEG, ["-version"]);
    version = firstLine(stdout);
    report("ffmpeg işə düşür", true, version);
  } catch (error) {
    report("ffmpeg işə düşür", false, firstLine(error?.message || error));
    return false;
  }

  try {
    const { stdout } = await run(FFMPEG, ["-hide_banner", "-encoders"]);
    report(
      "libwebp_anim kodlaşdırıcısı",
      /libwebp_anim/.test(stdout),
      "animasiyalı WebP üçün mütləqdir (ffmpeg-i --enable-libwebp ilə qur)",
    );
    report(
      "libopus kodlaşdırıcısı",
      /libopus/.test(stdout),
      "səs üçün mütləqdir (ffmpeg-i --enable-libopus ilə qur)",
    );
  } catch (error) {
    report("ffmpeg kodekləri", false, firstLine(error?.message || error));
  }
  return true;
}

async function checkFfprobe() {
  try {
    const { stdout } = await run(FFPROBE, ["-version"]);
    report("ffprobe işə düşür", true, firstLine(stdout));
  } catch (error) {
    report("ffprobe işə düşür", false, firstLine(error?.message || error));
  }
}

function checkAuth() {
  const creds = join(AUTH_DIR, "creds.json");
  const exists = existsSync(creds);
  report(
    "WhatsApp cihazı qeydiyyatdan keçib",
    exists,
    exists ? creds : `${creds} yoxdur — botu işə salıb QR/kod ilə bağla`,
  );
}

function checkWebp(webp) {
  const vp8x = webp.indexOf(Buffer.from("VP8X", "ascii"));
  const okHeader = webp.toString("ascii", 0, 4) === "RIFF" && webp.toString("ascii", 8, 12) === "WEBP";
  report("nəticə RIFF/WEBP formatındadır", okHeader);

  if (vp8x > 0) {
    const payload = vp8x + 8;
    const flags = webp[payload];
    const width = webp.readUIntLE(payload + 4, 3) + 1;
    const height = webp.readUIntLE(payload + 7, 3) + 1;
    report("animasiya bayrağı (VP8X)", (flags & 0x02) !== 0, `flags=0x${flags.toString(16)}`);
    report("ölçü 512×512", width === 512 && height === 512, `${width}×${height}`);
  } else {
    report("animasiya bayrağı (VP8X)", false, "VP8X bloku tapılmadı");
  }

  report("animasiya kadrları (ANMF)", webp.indexOf(Buffer.from("ANMF", "ascii")) > 0);
  report(
    `həcm ≤ ${(MAX_WEBP_BYTES / 1024).toFixed(0)} KB`,
    webp.length <= MAX_WEBP_BYTES,
    `${(webp.length / 1024).toFixed(1)} KB`,
  );
}

async function checkConversion() {
  const work = await mkdtemp(join(tmpdir(), "soundsticker-doctor-"));
  const input = join(work, "test.mp4");
  const oggPath = join(work, "test.ogg");

  try {
    await run(FFMPEG, [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-shortest",
      input,
    ]);
    report("test videosu yaradıldı", true, "320×240, 25 fps, 2 san");
  } catch (error) {
    report("test videosu yaradıldı", false, firstLine(error?.message || error));
    return;
  }

  const started = Date.now();
  let sticker = null;
  try {
    sticker = await convertToSoundSticker(input, {
      maxSeconds: 2,
      withSound: true,
      pack: "Doctor",
      author: "paralygma",
      emojis: ["✅"],
      log: () => {},
    });
    report(
      "çevrilmə keçdi",
      true,
      `${sticker.fps} fps · q${sticker.quality} · ${sticker.attempts} cəhd · ${((Date.now() - started) / 1000).toFixed(1)} san`,
    );
  } catch (error) {
    report("çevrilmə keçdi", false, firstLine(error?.message || error));
    return;
  }

  checkWebp(sticker.webp);

  if (!sticker.ogg) {
    report("Ogg/Opus səsi", false, "səs yaradılmadı (video-da audio treki varmı?)");
    return;
  }

  report("Ogg konteyneri", sticker.ogg.toString("ascii", 0, 4) === "OggS");
  report("Opus başlığı", sticker.ogg.indexOf(Buffer.from("OpusHead", "ascii")) > 0);

  try {
    await writeFile(oggPath, sticker.ogg);
    const info = await describe(oggPath);
    // `describe` asks only for stream=codec_name,channels,sample_rate,width,height,
    // so the Ogg file has exactly one (audio) stream.
    const audio = (info.streams || [])[0] || {};
    report(
      "səs mono 48 kHz Opus",
      audio.codec_name === "opus" && audio.channels === 1 && Number(audio.sample_rate) === 48000,
      `${audio.codec_name || "?"} · ${audio.channels || "?"} kanal · ${audio.sample_rate || "?"} Hz`,
    );
  } catch (error) {
    report("səs mono 48 kHz Opus", false, firstLine(error?.message || error));
  }

  // Keep the artefacts so a failing device can be inspected.
  const webpPath = join(tmpdir(), "soundsticker-doctor.webp");
  await writeFile(webpPath, sticker.webp);
  await writeFile(join(tmpdir(), "soundsticker-doctor.ogg"), sticker.ogg);
  console.log(`\n  nəticə faylları: ${webpPath}`);
}

async function main() {
  console.log("Sound Sticker bot — özünü yoxlama\n");
  await mkdir(AUTH_DIR, { recursive: true });

  await checkNode();
  checkAuth();
  const ffmpegOk = await checkFfmpeg();
  await checkFfprobe();
  if (ffmpegOk) {
    await checkConversion();
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    failed.length === 0
      ? `\n✓ hamısı qaydasındadır (${results.length} yoxlama)`
      : `\n✗ ${failed.length} yoxlama uğursuz oldu: ${failed.map((result) => result.name).join(", ")}`,
  );
  process.exitCode = failed.length === 0 ? 0 : 1;
}

await main().catch((error) => {
  console.error("Yoxlama gözlənilməz xəta ilə dayandı:", error?.message || error);
  process.exitCode = 1;
});
