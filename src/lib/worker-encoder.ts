import type { StickerResult } from "./sticker";

export type WorkerEncoderOptions = {
  size: number;
  limit: number;
  fps: number;
  totalFrames: number;
  onProgress?: (frames: number) => void;
};

type WorkerResponse =
  | { type: "progress"; frames: number; bytes: number }
  | { type: "done"; bytes: ArrayBuffer; quality: number; fps: number; frameCount: number }
  | { type: "error"; message: string };

export function supportsWorkerEncoding(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof ImageData !== "undefined"
  );
}

/**
 * Streams composed frames to the encoding worker. At most `maxQueue` frames are
 * in flight, so `addFrame` waits (and the capture loop pauses) instead of
 * buffering the whole clip in memory.
 */
export class WorkerStickerEncoder {
  private readonly worker: Worker;
  private readonly options: WorkerEncoderOptions;
  private readonly waiters: Array<() => void> = [];
  private readonly maxQueue = 6;
  private inflight = 0;
  private failure: Error | null = null;
  private settle: {
    resolve: (result: StickerResult) => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(options: WorkerEncoderOptions) {
    this.options = options;
    this.worker = new Worker(new URL("../worker/sticker.worker.ts", import.meta.url), {
      type: "module",
    });
    this.worker.onmessage = (event: MessageEvent) => this.handle(event.data as WorkerResponse);
    this.worker.onerror = (event: ErrorEvent) =>
      this.fail(new Error(event.message || "Worker xətası"));
    this.worker.postMessage({
      type: "start",
      size: options.size,
      limit: options.limit,
      fps: options.fps,
      totalFrames: options.totalFrames,
    });
  }

  private handle(message: WorkerResponse) {
    if (message.type === "progress") {
      this.inflight = Math.max(0, this.inflight - 1);
      this.release();
      this.options.onProgress?.(message.frames);
      return;
    }

    if (message.type === "done") {
      const resolve = this.settle?.resolve;
      this.settle = null;
      resolve?.({
        bytes: new Uint8Array(message.bytes),
        quality: message.quality,
        fps: message.fps,
        frameCount: message.frameCount,
      });
      return;
    }

    this.fail(new Error(message.message));
  }

  private release() {
    while (this.waiters.length > 0 && this.inflight < this.maxQueue) {
      this.waiters.shift()?.();
    }
  }

  private fail(error: Error) {
    this.failure = this.failure ?? error;
    this.settle?.reject(this.failure);
    this.settle = null;
    this.release();
  }

  async addFrame(pixels: Uint8ClampedArray, durationMs: number): Promise<void> {
    if (this.failure) {
      throw this.failure;
    }
    while (this.inflight >= this.maxQueue) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      if (this.failure) {
        throw this.failure;
      }
    }

    this.inflight += 1;
    const buffer = pixels.buffer as ArrayBuffer;
    this.worker.postMessage({ type: "frame", data: buffer, durationMs }, [buffer]);
  }

  finish(): Promise<StickerResult> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    return new Promise<StickerResult>((resolve, reject) => {
      this.settle = { resolve, reject };
      this.worker.postMessage({ type: "finish" });
    });
  }

  reset() {
    this.inflight = 0;
    this.release();
    this.worker.postMessage({ type: "reset" });
  }

  dispose() {
    this.worker.terminate();
  }
}
