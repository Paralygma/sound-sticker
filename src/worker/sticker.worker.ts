import { StickerAssembler } from "../lib/sticker";

type StartMessage = {
  type: "start";
  size: number;
  limit: number;
  fps: number;
  totalFrames: number;
};
type FrameMessage = { type: "frame"; data: ArrayBuffer; durationMs: number };
type ResetMessage = { type: "reset" };
type FinishMessage = { type: "finish" };
type Incoming = StartMessage | FrameMessage | ResetMessage | FinishMessage;

const scope = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent) => void) | null;
};

let assembler: StickerAssembler | null = null;
let canvas: OffscreenCanvas | null = null;
let chain: Promise<void> = Promise.resolve();

function createEncoder() {
  return async (
    pixels: Uint8ClampedArray<ArrayBuffer>,
    width: number,
    height: number,
    quality: number,
  ): Promise<Uint8Array> => {
    if (!canvas) {
      canvas = new OffscreenCanvas(width, height);
    }
    if (canvas.width !== width) {
      canvas.width = width;
    }
    if (canvas.height !== height) {
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("OffscreenCanvas 2D dəstəklənmir");
    }
    ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/webp", quality });
    return new Uint8Array(await blob.arrayBuffer());
  };
}

function start(message: StartMessage) {
  assembler = new StickerAssembler({
    size: message.size,
    limit: message.limit,
    fps: message.fps,
    totalFrames: message.totalFrames,
    encode: createEncoder(),
  });
}

function progress() {
  if (!assembler) {
    return;
  }
  scope.postMessage({
    type: "progress",
    frames: assembler.frameCount,
    bytes: assembler.encodedBytes,
  });
}

function enqueue(task: () => Promise<void>) {
  chain = chain.then(task).catch((error: unknown) => {
    scope.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

scope.onmessage = (event: MessageEvent) => {
  const message = event.data as Incoming;

  if (message.type === "start") {
    start(message);
    chain = Promise.resolve();
    return;
  }

  if (message.type === "reset") {
    enqueue(async () => {
      assembler = null;
    });
    return;
  }

  if (message.type === "frame") {
    const pixels = new Uint8ClampedArray(message.data);
    const durationMs = message.durationMs;
    enqueue(async () => {
      if (!assembler) {
        throw new Error("Worker hələ başlamayıb");
      }
      await assembler.addFrame(pixels, durationMs);
      progress();
    });
    return;
  }

  if (message.type === "finish") {
    enqueue(async () => {
      if (!assembler) {
        throw new Error("Worker hələ başlamayıb");
      }
      const result = await assembler.finish();
      scope.postMessage(
        {
          type: "done",
          bytes: result.bytes.buffer,
          quality: result.quality,
          fps: result.fps,
          frameCount: result.frameCount,
        },
        [result.bytes.buffer as ArrayBuffer],
      );
    });
  }
};
