import { randomBytes } from "node:crypto";
import {
  generateMessageIDV2,
  prepareWAMessageMedia,
  proto,
} from "@whiskeysockets/baileys";
import { patchSoundStickerProto } from "./proto-patch.js";

patchSoundStickerProto(proto);

/**
 * Builds the message a phone expects for a sticker that carries sound:
 *   Message.audioStickerMessage (134)
 *     FutureProofMessage.message
 *       Message.stickerMessage (26)
 *         StickerMessage.audioMessage (26)
 */
export function buildSoundStickerContent({ stickerMessage, audioMessage, emojis = ["🎵"], seconds }) {
  const sticker = {
    ...stickerMessage,
    mimetype: "image/webp",
    width: 512,
    height: 512,
    isAnimated: true,
    emojis: emojis.join(""),
    ...(audioMessage
      ? {
          audioMessage: {
            ...audioMessage,
            mimetype: audioMessage.mimetype || "audio/ogg; codecs=opus",
            ptt: false,
            seconds: Math.max(1, Math.round(seconds || 1)),
          },
        }
      : {}),
  };

  if (!audioMessage) {
    return { stickerMessage: sticker };
  }
  return { audioStickerMessage: { message: { stickerMessage: sticker } } };
}

export async function sendSoundSticker(sock, jid, payload, logger) {
  const upload = sock.waUploadToServer;
  if (typeof upload !== "function") {
    throw new Error("Soket media yükləyə bilmir (bağlantı hazır deyil)");
  }

  const stickerMedia = await prepareWAMessageMedia(
    { sticker: payload.webp },
    { upload, logger },
  );
  if (!stickerMedia?.stickerMessage) {
    throw new Error("Stiker media hazırlanmadı");
  }
  stickerMedia.stickerMessage.isAnimated = true;
  stickerMedia.stickerMessage.stickerSentTs = Date.now();
  stickerMedia.stickerMessage.premium = 0;

  let audioMedia = null;
  if (payload.ogg) {
    const prepared = await prepareWAMessageMedia(
      {
        audio: payload.ogg,
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
        seconds: Math.round(payload.audioSeconds || payload.seconds),
      },
      { upload, logger },
    );
    audioMedia = prepared?.audioMessage || null;
    if (!audioMedia) {
      throw new Error("Səs media hazırlanmadı");
    }
  }

  const content = buildSoundStickerContent({
    stickerMessage: stickerMedia.stickerMessage,
    audioMessage: audioMedia,
    seconds: payload.audioSeconds || payload.seconds,
  });
  content.messageContextInfo = { messageSecret: randomBytes(32) };

  const messageId = generateMessageIDV2(sock.user?.id);
  await sock.relayMessage(jid, content, {
    messageId,
    additionalAttributes: { mediatype: "sticker" },
  });
  return { messageId, withSound: Boolean(audioMedia) };
}
