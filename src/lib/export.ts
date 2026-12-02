import { buildOggOpus, type OpusPacket } from "./ogg";
import { STICKER_SIZE, composeFrame, type StickerStyle } from "./render";
import {
  canCaptureByPlayback,
  captureByPlayback,
  captureBySeeking,
  seekTo,
  type CaptureOptions,
} from "./capture";
import { StickerAssembler, createCanvasEncoder, type StickerResult } from "./sticker";
import { WorkerStickerEncoder, supportsWorkerEncoding } from "./worker-encoder";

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

type EncoderOptions = {
  size: number;
  limit: number;
  fps: number;
  totalFrames: number;
  onProgress?: (frames: number) => void;
};

/** Both the worker and the main-thread fallback expose this shape. */
type FrameEncoder = {
  addFrame: (pixels: Uint8ClampedArray, durationMs: number) => Promise<void>;
  finish: () => Promise<StickerResult>;
  reset: () => void;
  dispose: () => void;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

function createMainThreadEncoder(options: EncoderOptions): FrameEncoder {
  let assembler = new StickerAssembler({
    size: options.size,
    limit: options.limit,
    fps: options.fps,
    totalFrames: options.totalFrames,
    encode: createCanvasEncoder(),
  });
  return {
    async addFrame(pixels, durationMs) {
      await assembler.addFrame(pixels, durationMs);
      options.onProgress?.(assembler.frameCount);
    },
    finish: () => assembler.finish(),
    reset() {
      assembler = new StickerAssembler({
        size: options.size,
        limit: options.limit,
        fps: options.fps,
        totalFrames: options.totalFrames,
        encode: createCanvasEncoder(),
      });
    },
    dispose() {
      /* nothing to release */
    },
  };
}

async function runBuild(
  video: HTMLVideoElement,
  start: number,
  end: number,
  style: StickerStyle,
  onProgress: Progress,
  useWorker: boolean,
): Promise<StickerBuild> {
  const totalFrames = Math.max(2, Math.round((end - start) * TARGET_FPS));
  const durationMs = Math.round(1000 / TARGET_FPS);
  const options: EncoderOptions = {
    size: STICKER_SIZE,
    limit: STICKER_MAX_BYTES,
    fps: TARGET_FPS,
    totalFrames,
    onProgress: (frames) =>
      onProgress(
        "kadrlar kodlaşdırılır",
        0.55 + (0.4 * Math.min(frames, totalFrames)) / Math.max(1, totalFrames),
      ),
  };

  const encoder: FrameEncoder = useWorker
    ? new WorkerStickerEncoder(options)
    : createMainThreadEncoder(options);

  try {
    const capture: CaptureOptions = {
      video,
      start,
      end,
      fps: TARGET_FPS,
      style,
      sink: (pixels) => encoder.addFrame(pixels, durationMs),
      onProgress: (ratio) => onProgress("kadrlar tutulur", ratio * 0.55),
    };

    if (canCaptureByPlayback(video)) {
      try {
        await captureByPlayback({ ...capture, maxQueue: 5 });
      } catch (error) {
        console.warn("[sound-sticker] playback capture failed, seeking instead:", error);
        encoder.reset();
        await captureBySeeking(capture);
      }
    } else {
      await captureBySeeking(capture);
    }

    const result = await encoder.finish();
    const buffer = result.bytes.buffer.slice(
      result.bytes.byteOffset,
      result.bytes.byteOffset + result.bytes.byteLength,
    ) as ArrayBuffer;

    return {
      blob: new Blob([buffer], { type: "image/webp" }),
      fps: result.fps,
      frameCount: result.frameCount,
      quality: result.quality,
    };
  } finally {
    encoder.dispose();
  }
}

export async function buildSticker(
  video: HTMLVideoElement,
  start: number,
  end: number,
  style: StickerStyle,
  onProgress: Progress,
): Promise<StickerBuild> {
  const modes = supportsWorkerEncoding() ? [true, false] : [false];
  let lastError: unknown = null;

  for (const useWorker of modes) {
    try {
      return await runBuild(video, start, end, style, onProgress, useWorker);
    } catch (error) {
      lastError = error;
      console.warn("[sound-sticker] sticker build failed, trying fallback:", error);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Stiker hazırlanmadı");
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
