import { buildAnimatedWebp, type WebpFrame } from "./webp";
import { buildOggOpus, type OpusPacket } from "./ogg";
import { composeFrame, STICKER_SIZE, type StickerStyle } from "./render";

export const MAX_SECONDS = 10;
export const STICKER_MAX_BYTES = 500 * 1024;
export const AUDIO_MAX_BYTES = 1024 * 1024;
export const TARGET_FPS = 30;

export type Progress = (label: string, ratio: number) => void;

export type Recording = { blob: Blob; mime: string; ext: string };

export type StickerBuild = {
  blob: Blob;
  fps: number;
  frameCount: number;
  quality: number;
};

type MimeCandidate = { mime: string; ext: string };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function seekTo(video: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve) => {
    const limit = Number.isFinite(video.duration)
      ? Math.max(0, video.duration - 0.001)
      : time;
    const target = Math.max(0, Math.min(time, limit));
    if (Math.abs(video.currentTime - target) < 0.004 && video.readyState >= 2) {
      resolve();
      return;
    }

    let timer = 0;
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      video.removeEventListener("seeked", finish);
      window.clearTimeout(timer);
      resolve();
    };
    timer = window.setTimeout(finish, 1200);
    video.addEventListener("seeked", finish);
    video.currentTime = target;
  });
}

/* ------------------------------------------------------------------ */
/* MIME capabilities                                                  */
/* ------------------------------------------------------------------ */

export function audioCandidates(): MimeCandidate[] {
  if (typeof MediaRecorder === "undefined") {
    return [];
  }
  return [
    { mime: "audio/ogg;codecs=opus", ext: "ogg" },
    { mime: "audio/mp4;codecs=mp4a.40.2", ext: "m4a" },
    { mime: "audio/mp4", ext: "m4a" },
    { mime: "audio/webm;codecs=opus", ext: "webm" },
  ].filter((candidate) => MediaRecorder.isTypeSupported(candidate.mime));
}

export function videoCandidates(): MimeCandidate[] {
  if (typeof MediaRecorder === "undefined") {
    return [];
  }
  return [
    { mime: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", ext: "mp4" },
    { mime: "video/mp4", ext: "mp4" },
    { mime: "video/webm;codecs=vp9,opus", ext: "webm" },
    { mime: "video/webm;codecs=vp8,opus", ext: "webm" },
    { mime: "video/webm", ext: "webm" },
  ].filter((candidate) => MediaRecorder.isTypeSupported(candidate.mime));
}

export function canEncodeOpus(): boolean {
  return typeof AudioEncoder !== "undefined";
}

/** `isTypeSupported` lies on some builds, so construction is the real test. */
function createRecorder(
  stream: MediaStream,
  candidates: MimeCandidate[],
  options: MediaRecorderOptions,
): { recorder: MediaRecorder; candidate: MimeCandidate } {
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      const recorder = new MediaRecorder(stream, { ...options, mimeType: candidate.mime });
      return { recorder, candidate };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new Error("Bu brauzerdə uyğun kodek tapılmadı");
}

/* ------------------------------------------------------------------ */
/* Audio graph: the video element is routed through Web Audio so its   */
/* soundtrack can be captured.                                        */
/* ------------------------------------------------------------------ */

type Graph = {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  monitor: GainNode;
};

const graphs = new WeakMap<HTMLVideoElement, Graph>();

function graphFor(video: HTMLVideoElement): Graph {
  let graph = graphs.get(video);
  if (!graph) {
    const ctx = new AudioContext();
    const source = ctx.createMediaElementSource(video);
    const monitor = ctx.createGain();
    source.connect(monitor);
    monitor.connect(ctx.destination);
    graph = { ctx, source, monitor };
    graphs.set(video, graph);
  }
  return graph;
}

/* ------------------------------------------------------------------ */
/* Sticker (.webp)                                                     */
/* ------------------------------------------------------------------ */

export async function buildSticker(
  video: HTMLVideoElement,
  start: number,
  end: number,
  style: StickerStyle,
  onProgress: Progress,
): Promise<StickerBuild> {
  const canvas = document.createElement("canvas");
  canvas.width = STICKER_SIZE;
  canvas.height = STICKER_SIZE;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    throw new Error("Canvas 2D dəstəklənmir");
  }

  const encode = (quality: number) =>
    new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("WebP kodlaşdırması alınmadı"))),
        "image/webp",
        quality,
      );
    });

  const fps = TARGET_FPS;
  const count = Math.max(2, Math.round((end - start) * fps));
  const qualities = [0.92, 0.82, 0.7, 0.55, 0.42, 0.3, 0.2];

  // 1. Probe a few frames so the whole animation can be sized in one pass.
  const probeCount = Math.min(3, count);
  const probeIndexes = Array.from({ length: probeCount }, (_, i) =>
    Math.round((i * (count - 1)) / Math.max(1, probeCount - 1)),
  );

  let quality = qualities[qualities.length - 1];
  for (let q = 0; q < qualities.length; q += 1) {
    const candidate = qualities[q];
    let bytes = 0;
    for (let i = 0; i < probeCount; i += 1) {
      onProgress(
        "keyfiyyət ölçülür",
        0.04 + ((q * probeCount + i) / (qualities.length * probeCount)) * 0.06,
      );
      await seekTo(video, Math.min(end - 0.02, start + probeIndexes[i] / fps));
      composeFrame(ctx, video, style);
      bytes += (await encode(candidate)).size;
    }
    quality = candidate;
    const estimate = (bytes / probeCount) * count;
    if (estimate <= STICKER_MAX_BYTES * 0.9) {
      break;
    }
  }

  // 2. Encode every frame at the chosen quality.
  const encoded: { file: Uint8Array; durationMs: number }[] = [];
  for (let i = 0; i < count; i += 1) {
    await seekTo(video, Math.min(end - 0.02, start + i / fps));
    composeFrame(ctx, video, style);
    const blob = await encode(quality);
    encoded.push({
      file: new Uint8Array(await blob.arrayBuffer()),
      durationMs: Math.round(1000 / fps),
    });
    onProgress("kadrlar kodlaşdırılır", 0.1 + (0.85 * (i + 1)) / count);
  }

  // 3. Mux, then drop frames until the file fits WhatsApp's 500 KB budget.
  let drop = 1;
  let frames: WebpFrame[] = encoded.map((frame) => ({
    file: frame.file,
    durationMs: frame.durationMs,
  }));
  let bytes = buildAnimatedWebp(frames, STICKER_SIZE, 0);
  // Drop frames until it fits; keep at least 2 frames so it stays animated.
  // FPS is sacrificed only after quality reduction (done above) is exhausted.
  while (bytes.length > STICKER_MAX_BYTES && frames.length > 2) {
    drop *= 2;
    const next = encoded
      .filter((_, index) => index % drop === 0)
      .map((frame) => ({
        file: frame.file,
        durationMs: Math.round((1000 / fps) * drop),
      }));
    if (next.length < 2) {
      break;
    }
    frames = next;
    bytes = buildAnimatedWebp(frames, STICKER_SIZE, 0);
    onProgress("ölçü uyğunlaşdırılır", 0.96);
  }

  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;

  return {
    blob: new Blob([buffer], { type: "image/webp" }),
    fps: fps / drop,
    frameCount: frames.length,
    quality,
  };
}

/* ------------------------------------------------------------------ */
/* Soundtrack: Ogg/Opus via WebCodecs, MediaRecorder as fallback       */
/* ------------------------------------------------------------------ */

export async function encodeOggOpus(
  source: Blob,
  start: number,
  end: number,
  onProgress: Progress,
): Promise<Recording> {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    throw new Error("Opus kodlaşdırıcısı yoxdur");
  }
  if (source.size > 120 * 1024 * 1024) {
    throw new Error("Fayl çox böyükdür, səs real vaxtda yazılacaq");
  }
  onProgress("səs açılır", 0.05);

  const targetRate = 48000;
  const decodeContext = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeContext.decodeAudioData(await source.arrayBuffer());
  } finally {
    void decodeContext.close();
  }
  const duration = Math.max(0.05, Math.min(end - start, decoded.duration - start));
  const channels = Math.min(2, Math.max(1, decoded.numberOfChannels));
  const frames = Math.max(960, Math.ceil(duration * targetRate));

  const offline = new OfflineAudioContext(channels, frames, targetRate);
  const node = offline.createBufferSource();
  node.buffer = decoded;
  node.connect(offline.destination);
  node.start(0, Math.max(0, start), duration);
  const rendered = await offline.startRendering();

  const planes: Float32Array[] = [];
  for (let channel = 0; channel < channels; channel += 1) {
    planes.push(rendered.getChannelData(channel));
  }

  const packets: OpusPacket[] = [];
  let encoderError: unknown = null;
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const endMicros = chunk.timestamp + (chunk.duration ?? 0);
      packets.push({ data, granule: Math.round((endMicros / 1_000_000) * targetRate) });
    },
    error: (error) => {
      encoderError = error;
    },
  });

  encoder.configure({
    codec: "opus",
    sampleRate: targetRate,
    numberOfChannels: channels,
    bitrate: 64_000,
  });

  const block = 960; // 20 ms at 48 kHz
  const totalBlocks = Math.ceil(rendered.length / block);
  for (let offset = 0, index = 0; offset < rendered.length; offset += block, index += 1) {
    const count = Math.min(block, rendered.length - offset);
    const data = new Float32Array(count * channels);
    for (let channel = 0; channel < channels; channel += 1) {
      data.set(planes[channel].subarray(offset, offset + count), channel * count);
    }
    const audioData = new AudioData({
      format: "f32-planar",
      sampleRate: targetRate,
      numberOfFrames: count,
      numberOfChannels: channels,
      timestamp: Math.round((offset / targetRate) * 1_000_000),
      data,
    });
    encoder.encode(audioData);
    audioData.close();

    if (index % 25 === 0) {
      onProgress("səs kodlaşdırılır", index / totalBlocks);
      await wait(0);
    }
    if (encoderError) {
      break;
    }
  }

  await encoder.flush();
  encoder.close();

  if (encoderError) {
    throw encoderError instanceof Error ? encoderError : new Error("Opus kodlaşdırması alınmadı");
  }
  if (packets.length === 0) {
    throw new Error("Səs paketləri yazılmadı");
  }

  const bytes = buildOggOpus(packets, channels);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  onProgress("səs hazırdır", 1);

  return { blob: new Blob([buffer], { type: "audio/ogg" }), mime: "audio/ogg; codecs=opus", ext: "ogg" };
}

async function recordAudioFallback(
  video: HTMLVideoElement,
  start: number,
  end: number,
  onProgress: Progress,
): Promise<Recording> {
  const candidates = audioCandidates();
  const graph = graphFor(video);
  await graph.ctx.resume();

  const destination = graph.ctx.createMediaStreamDestination();
  graph.source.connect(destination);
  graph.monitor.gain.value = 0;
  video.muted = false;

  try {
    const { recorder, candidate } = createRecorder(destination.stream, candidates, {
      audioBitsPerSecond: 96_000,
    });
    const chunks: BlobPart[] = [];
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    await seekTo(video, start);
    recorder.start(120);
    await video.play();
    const span = Math.max(0.1, end - start);
    await new Promise<void>((resolve) => {
      const tick = () => {
        onProgress("səs yazılır", Math.min(1, (video.currentTime - start) / span));
        if (video.currentTime >= end - 0.03 || video.ended || video.paused) {
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    video.pause();
    recorder.stop();
    await stopped;

    return {
      blob: new Blob(chunks, { type: candidate.mime.split(";")[0] }),
      mime: candidate.mime,
      ext: candidate.ext,
    };
  } finally {
    graph.source.disconnect(destination);
    graph.monitor.gain.value = 1;
    video.pause();
  }
}

export async function exportAudio(
  source: Blob,
  video: HTMLVideoElement,
  start: number,
  end: number,
  onProgress: Progress,
): Promise<Recording> {
  try {
    return await encodeOggOpus(source, start, end, onProgress);
  } catch {
    return await recordAudioFallback(video, start, end, onProgress);
  }
}

/* ------------------------------------------------------------------ */
/* Shareable clip (picture with sound)                                */
/* ------------------------------------------------------------------ */

export async function recordClip(
  video: HTMLVideoElement,
  start: number,
  end: number,
  style: StickerStyle,
  withSound: boolean,
  onProgress: Progress,
): Promise<Recording> {
  const canvas = document.createElement("canvas");
  canvas.width = STICKER_SIZE;
  canvas.height = STICKER_SIZE;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    throw new Error("Canvas 2D dəstəklənmir");
  }
  composeFrame(ctx, video, style);

  const stream = canvas.captureStream(30);
  const graph = graphFor(video);
  await graph.ctx.resume();

  let destination: MediaStreamAudioDestinationNode | null = null;
  if (withSound) {
    destination = graph.ctx.createMediaStreamDestination();
    graph.source.connect(destination);
    graph.monitor.gain.value = 0;
    for (const track of destination.stream.getAudioTracks()) {
      stream.addTrack(track);
    }
    video.muted = false;
  }

  try {
    const { recorder, candidate } = createRecorder(stream, videoCandidates(), {
      videoBitsPerSecond: 2_500_000,
      ...(withSound ? { audioBitsPerSecond: 96_000 } : {}),
    });
    const chunks: BlobPart[] = [];
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    await seekTo(video, start);
    recorder.start(120);
    await video.play();

    await new Promise<void>((resolve) => {
      const draw = () => {
        composeFrame(ctx, video, style);
        const span = Math.max(0.1, end - start);
        onProgress("klip yazılır", Math.min(1, (video.currentTime - start) / span));
        if (video.currentTime >= end - 0.03 || video.ended || video.paused) {
          resolve();
          return;
        }
        requestAnimationFrame(draw);
      };
      requestAnimationFrame(draw);
    });

    composeFrame(ctx, video, style);
    await wait(80);
    video.pause();
    recorder.stop();
    await stopped;

    return {
      blob: new Blob(chunks, { type: candidate.mime.split(";")[0] }),
      mime: candidate.mime,
      ext: candidate.ext,
    };
  } finally {
    for (const track of stream.getTracks()) {
      track.stop();
    }
    if (destination) {
      graph.source.disconnect(destination);
    }
    graph.monitor.gain.value = 1;
    video.pause();
  }
}
