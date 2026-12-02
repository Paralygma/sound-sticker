import { composeFrame, STICKER_SIZE, type StickerStyle } from "./render";

export type FrameSink = (pixels: Uint8ClampedArray, index: number) => void | Promise<void>;

export type CaptureOptions = {
  video: HTMLVideoElement;
  start: number;
  end: number;
  fps: number;
  style: StickerStyle;
  sink: FrameSink;
  onProgress?: (ratio: number) => void;
};

type FrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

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

export function canCaptureByPlayback(video: HTMLVideoElement): boolean {
  return typeof (video as FrameCallbackVideo).requestVideoFrameCallback === "function";
}

function createSurface(): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  canvas.width = STICKER_SIZE;
  canvas.height = STICKER_SIZE;
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!ctx) {
    throw new Error("Canvas 2D dəstəklənmir");
  }
  return ctx;
}

/**
 * Grabs frames while the video plays normally (muted) in real time, instead of
 * seeking once per frame. `requestVideoFrameCallback` fires for every presented
 * video frame, so a 10-second clip is captured in about 10 seconds rather than
 * one seek per frame.
 *
 * Playback pauses briefly whenever the encoder queue is full, which gives
 * natural backpressure without buffering the whole clip in memory.
 */
export async function captureByPlayback(
  options: CaptureOptions & { maxQueue?: number },
): Promise<number> {
  const { video, start, end, fps, style, sink, onProgress, maxQueue = 5 } = options;
  const source = video as FrameCallbackVideo;
  if (typeof source.requestVideoFrameCallback !== "function") {
    throw new Error("requestVideoFrameCallback dəstəklənmir");
  }

  const ctx = createSurface();
  const count = Math.max(2, Math.round((end - start) * fps));
  const step = (end - start) / count;
  const previousMuted = video.muted;
  const previousRate = video.playbackRate;

  await seekTo(video, start);
  video.pause();
  video.muted = true;
  video.playbackRate = 1;

  let emitted = 0;
  let pending = 0;
  let finished = false;
  let chain: Promise<void> = Promise.resolve();
  let handle = 0;
  let pausedForQueue = false;
  let lastCallback = performance.now();

  return new Promise<number>((resolve, reject) => {
    let watchdog = 0;

    const restore = () => {
      window.clearInterval(watchdog);
      video.removeEventListener("ended", onEnded);
      if (handle && typeof source.cancelVideoFrameCallback === "function") {
        source.cancelVideoFrameCallback(handle);
      }
      handle = 0;
      video.pause();
      video.muted = previousMuted;
      video.playbackRate = previousRate;
    };

    const fail = (error: unknown) => {
      if (finished) {
        return;
      }
      finished = true;
      restore();
      reject(error instanceof Error ? error : new Error("Kadr tutulmadı"));
    };

    const settle = () => {
      if (finished) {
        return;
      }
      finished = true;
      restore();
      chain.then(() => resolve(emitted)).catch(fail);
    };

    const maybeResume = () => {
      if (finished || !pausedForQueue || pending > 1) {
        return;
      }
      pausedForQueue = false;
      void video.play().catch(fail);
    };

    const push = (pixels: Uint8ClampedArray, index: number) => {
      pending += 1;
      chain = chain
        .then(() => sink(pixels, index))
        .catch((error) => fail(error))
        .then(() => {
          pending -= 1;
          maybeResume();
        });
    };

    const capture = () => {
      composeFrame(ctx, video, style);
      return ctx.getImageData(0, 0, STICKER_SIZE, STICKER_SIZE).data;
    };

    const emitUntil = (index: number) => {
      if (finished) {
        return;
      }
      const target = Math.max(0, Math.min(count - 1, index));
      if (target < emitted) {
        return;
      }
      const data = capture();
      while (emitted <= target) {
        push(emitted === target ? data : new Uint8ClampedArray(data), emitted);
        emitted += 1;
      }
      onProgress?.(emitted / count);
      if (emitted >= count) {
        settle();
        return;
      }
      if (pending >= maxQueue && !video.paused) {
        pausedForQueue = true;
        video.pause();
      }
    };

    const schedule = () => {
      if (finished) {
        return;
      }
      handle = source.requestVideoFrameCallback!(onFrame);
    };

    const onFrame = (_now: number, metadata: { mediaTime: number }) => {
      if (finished) {
        return;
      }
      lastCallback = performance.now();
      emitUntil(Math.floor((metadata.mediaTime - start) / step));
      if (finished) {
        return;
      }
      if (video.ended || video.currentTime >= end - 0.01) {
        emitUntil(count - 1);
        return;
      }
      schedule();
    };

    const onEnded = () => {
      if (finished) {
        return;
      }
      emitUntil(count - 1);
    };

    video.addEventListener("ended", onEnded);

    watchdog = window.setInterval(() => {
      if (finished || video.paused) {
        return;
      }
      if (performance.now() - lastCallback > 4000) {
        fail(new Error("Kadr axını dayandı"));
      }
    }, 500);

    schedule();
    void video.play().catch(fail);
  });
}

/** Deterministic fallback: seek to every frame timestamp and compose it. */
export async function captureBySeeking(options: CaptureOptions): Promise<number> {
  const { video, start, end, fps, style, sink, onProgress } = options;
  const ctx = createSurface();
  const count = Math.max(2, Math.round((end - start) * fps));

  for (let index = 0; index < count; index += 1) {
    const target = Math.min(Math.max(start, end - 0.02), start + index / fps);
    await seekTo(video, target);
    composeFrame(ctx, video, style);
    await sink(ctx.getImageData(0, 0, STICKER_SIZE, STICKER_SIZE).data, index);
    onProgress?.((index + 1) / count);
  }

  return count;
}
