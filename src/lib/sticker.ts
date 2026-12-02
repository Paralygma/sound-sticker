import { buildAnimatedWebp } from "./webp.ts";
import {
  BUDGET_TARGET,
  QUALITIES,
  chooseQualityIndex,
  cropPixels,
  diffRect,
  projectFinalBytes,
  shouldHalveFrameRate,
} from "./frames.ts";

/** Encodes RGBA pixels of exactly `width × height` into a still WebP file. */
export type EncodePixels = (
  pixels: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  quality: number,
) => Promise<Uint8Array>;

export type AssemblerOptions = {
  size: number;
  limit: number;
  fps: number;
  /** Planned frame count, used to project the final file size. */
  totalFrames: number;
  encode: EncodePixels;
};

export type StickerResult = {
  bytes: Uint8Array;
  quality: number;
  fps: number;
  frameCount: number;
};

type Entry = {
  file: Uint8Array;
  durationMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * Feeds composed 512×512 RGBA frames one at a time and produces the final
 * animated WebP.
 *
 * A frame is compared with the last *encoded* frame: identical frames only
 * extend the previous frame's duration, changed frames are encoded as just
 * their changed rectangle. Quality steps down while the projection is over
 * budget; once it is at its lowest and the file is still too large, the frame
 * rate is halved. Skipped frames are never encoded, so the next kept frame is
 * diffed against the previous kept frame and its rectangle covers everything
 * that changed in between — nothing is lost.
 */
export class StickerAssembler {
  private readonly options: AssemblerOptions;
  private entries: Entry[] = [];
  /** Pixels of the last frame actually encoded; every diff starts from here. */
  private prev: Uint8ClampedArray | null = null;
  private qualityIndex = 0;
  private byteCount = 0;
  private seenFrames = 0;
  /** Keep every `stride`-th frame; 1 means every frame. */
  private stride = 1;
  /** Moving average of recent frame sizes, used to project the final size. */
  private recentBytes: number | null = null;

  constructor(options: AssemblerOptions) {
    this.options = options;
  }

  get frameCount(): number {
    return this.entries.length;
  }

  get encodedBytes(): number {
    return this.byteCount;
  }

  async addFrame(pixels: Uint8ClampedArray, durationMs?: number): Promise<void> {
    const { size, fps, encode, limit } = this.options;
    const duration = durationMs ?? Math.round(1000 / fps);
    const index = this.seenFrames;
    this.seenFrames += 1;

    if (index > 0 && index % this.stride !== 0) {
      this.extendLastFrame(duration);
      return;
    }

    const rect = this.prev ? diffRect(this.prev, pixels, size, size) : { x: 0, y: 0, w: size, h: size };
    if (!rect) {
      this.extendLastFrame(duration);
      return;
    }

    const qualityIndex = chooseQualityIndex({
      currentIndex: this.qualityIndex,
      bytes: this.byteCount,
      recentBytes: this.recentBytes,
      remainingFrames: this.remainingFrames(),
      limit,
    });
    if (
      shouldHalveFrameRate({
        qualityIndex,
        stride: this.stride,
        totalFrames: this.options.totalFrames,
        encodedFrames: this.entries.length,
        projectedBytes: this.projectedBytes(),
        limit,
      })
    ) {
      this.stride *= 2;
    }

    // Last line of defence: once the budget is spent, further frames would only
    // push the file over the limit, so fold their time into what is on screen.
    if (
      this.entries.length >= 2 &&
      this.recentBytes !== null &&
      this.byteCount + this.recentBytes > limit * BUDGET_TARGET
    ) {
      this.extendLastFrame(duration);
      return;
    }

    const file = await encode(cropPixels(pixels, size, rect), rect.w, rect.h, QUALITIES[qualityIndex]);

    this.prev = pixels;
    this.qualityIndex = qualityIndex;
    this.byteCount += file.length + 32;
    this.entries.push({
      file,
      durationMs: duration,
      x: rect.x,
      y: rect.y,
      width: rect.w,
      height: rect.h,
    });

    const weight = this.entries.length > 1 ? 0.4 : 1;
    this.recentBytes =
      this.recentBytes === null
        ? file.length
        : this.recentBytes * (1 - weight) + file.length * weight;
  }

  async finish(): Promise<StickerResult> {
    const { size, fps } = this.options;
    if (this.entries.length === 0) {
      throw new Error("Stiker üçün kadr yoxdur");
    }

    return {
      bytes: buildAnimatedWebp(this.entries, size, 0),
      quality: QUALITIES[this.qualityIndex],
      fps: fps / this.stride,
      frameCount: this.entries.length,
    };
  }

  /** Frames still expected to be encoded, at the current stride. */
  private remainingFrames(): number {
    return Math.max(
      0,
      Math.ceil((this.options.totalFrames - this.seenFrames) / this.stride),
    );
  }

  /** Projected final size at the current stride, not at one frame per tick. */
  private projectedBytes(): number {
    return projectFinalBytes({
      bytes: this.byteCount,
      recentBytes: this.recentBytes,
      encodedFrames: this.entries.length,
      totalFrames: this.entries.length + this.remainingFrames(),
    });
  }

  /** Folds a frame that produces no image of its own into the one before it. */
  private extendLastFrame(durationMs: number): void {
    const last = this.entries[this.entries.length - 1];
    if (last) {
      last.durationMs += durationMs;
    }
  }
}

/** Canvas-backed encoder for the main thread (fallback when Workers are unavailable). */
export function createCanvasEncoder(): EncodePixels {
  const canvas = document.createElement("canvas");
  return async (pixels, width, height, quality) => {
    if (canvas.width !== width) {
      canvas.width = width;
    }
    if (canvas.height !== height) {
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      throw new Error("Canvas 2D dəstəklənmir");
    }
    ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => (result ? resolve(result) : reject(new Error("WebP kodlaşdırması alınmadı"))),
        "image/webp",
        quality,
      );
    });
    return new Uint8Array(await blob.arrayBuffer());
  };
}
