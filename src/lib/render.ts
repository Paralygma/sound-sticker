export const STICKER_SIZE = 512;

export type TextPosition = "top" | "middle" | "bottom";

export type StickerStyle = {
  text: string;
  position: TextPosition;
  fontSize: number;
  color: string;
  plate: boolean;
};

const FONT_STACK =
  '"Inter", "Helvetica Neue", "Segoe UI", "Noto Sans", Arial, sans-serif';

export function composeFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  style: StickerStyle,
) {
  const S = STICKER_SIZE;
  ctx.save();
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, S, S);

  const vw = video.videoWidth || 16;
  const vh = video.videoHeight || 9;
  const scale = Math.max(S / vw, S / vh);
  const dw = vw * scale;
  const dh = vh * scale;

  if (video.readyState >= 2) {
    ctx.drawImage(video, (S - dw) / 2, (S - dh) / 2, dw, dh);
  }

  drawText(ctx, style);
  ctx.restore();
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      continue;
    }
    let line = words[0];
    for (let i = 1; i < words.length; i += 1) {
      const candidate = `${line} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidth) {
        line = candidate;
      } else {
        lines.push(line);
        line = words[i];
      }
    }
    lines.push(line);
  }
  return lines;
}

function drawText(ctx: CanvasRenderingContext2D, style: StickerStyle) {
  const text = style.text.trim();
  if (!text) {
    return;
  }

  const S = STICKER_SIZE;
  const size = style.fontSize;
  ctx.save();
  ctx.font = `900 ${size}px ${FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const lines = wrapLines(ctx, text, S * 0.86);
  const lineHeight = Math.round(size * 1.14);
  const blockHeight = lines.length * lineHeight;
  const margin = 34;

  let top = margin;
  if (style.position === "middle") {
    top = (S - blockHeight) / 2;
  } else if (style.position === "bottom") {
    top = S - margin - blockHeight;
  }

  if (style.plate) {
    let widest = 0;
    for (const line of lines) {
      widest = Math.max(widest, ctx.measureText(line).width);
    }
    const padX = 20;
    const padY = 12;
    ctx.beginPath();
    ctx.roundRect(
      (S - widest) / 2 - padX,
      top - padY,
      widest + padX * 2,
      blockHeight + padY * 2,
      16,
    );
    ctx.fillStyle = "rgba(8, 10, 6, 0.62)";
    ctx.fill();
  }

  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(3, size * 0.13);
  ctx.strokeStyle = style.plate ? "rgba(8, 10, 6, 0.55)" : "rgba(0, 0, 0, 0.45)";
  ctx.fillStyle = style.color;

  lines.forEach((line, index) => {
    const y = top + lineHeight * index + lineHeight / 2;
    ctx.strokeText(line, S / 2, y);
    ctx.fillText(line, S / 2, y);
  });

  ctx.restore();
}
