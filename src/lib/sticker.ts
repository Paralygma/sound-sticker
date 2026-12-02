import { buildAnimatedWebp } from "./webp.ts";
import {
  QUALITIES,
  applyDrop,
  chooseQualityIndex,
  cropPixels,
  diffRect,
  planBudget,
  projectFinalBytes,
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
 * Each frame is compared with the previous one; unchanged frames only extend
 * the previous frame's duration, changed frames are encoded as just their
 * changed rectangle. The quality step is lowered as soon as the running total
 * projects past the byte limit, and `finish` halves the frame rate if the
 * result is still too large.
 */
export class StickerAssembler {
  private readonly options: AssemblerOptions;
  private entries: Entry[] = [];
  private prev: Uint8ClampedArray | null = null;
  private qualityIndex = 0;
  private byteCount = 0;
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
    const { size, fps, encode } = this.options;
    const duration = durationMs ?? Math.round(1000 / fps);
    const rect = this.prev ? diffRect(this.prev, pixels, size, size) : { x: 0, y: 0, w: size, h: size };

    this.prev = pixels;

    if (!rect) {
      const last = this.entries[this.entries.length - 1];
      if (last) {
        last.durationMs += duration;
      }
      return;
    }

    const quality = QUALITIES[this.qualityIndex];
    const file = await encode(cropPixels(pixels, size, rect), rect.w, rect.h, quality);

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

    this.qualityIndex = chooseQualityIndex(
      this.qualityIndex,
      projectFinalBytes({
        bytes: this.byteCount,
        recentBytes: this.recentBytes,
        encodedFrames: this.entries.length,
        totalFrames: this.options.totalFrames,
      }),
      this.options.limit,
    );
  }

  async finish(): Promise<StickerResult> {
    const { size, limit, fps } = this.options;
    if (this.entries.length === 0) {
      throw new Error("Stiker üçün kadr yoxdur");
    }

    const mux = (entries: Entry[]) =>
      buildAnimatedWebp(
        entries.map((entry) => ({
          file: entry.file,
          durationMs: entry.durationMs,
          x: entry.x,
          y: entry.y,
          width: entry.width,
          height: entry.height,
        })),
        size,
        0,
      );

    const planned = planBudget(this.entries, limit, mux);

    return {
      bytes: planned.bytes,
      quality: QUALITIES[this.qualityIndex],
      fps: fps / planned.drop,
      frameCount: planned.entries.length,
    };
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

export { applyDrop };
