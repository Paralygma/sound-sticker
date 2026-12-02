import { randomBytes } from "node:crypto";
import {
  generateMessageIDV2,
  generateWAMessage,
  prepareWAMessageMedia,
  proto,
} from "@whiskeysockets/baileys";
import { patchSoundStickerProto, registerPendingSoundSticker } from "./proto-patch.js";

patchSoundStickerProto(proto);

/**
 * Sends a (possibly sound) sticker to `jid`.
 *
 * Strategy (mirrors the proven wa-sound-sticker approach):
 *   - Generate a normal `{ sticker }` message with `generateWAMessage`, so
 *     Baileys still computes mediatype="sticker", keys, senderKeyDistribution,
 *     messageContextInfo, etc. (this is what the server requires).
 *   - Upload the audio separately and register it as a pending attachment on
 *     the sticker object.
 *   - At encode time the proto patch drops the top-level `stickerMessage` and
 *     re-emits it as `Message.audioStickerMessage` (field 134) wrapping the
 *     sticker + audio. `deviceSentMessage` (field 31) keeps field 134, so the
 *     sender's other devices receive it too.
 */
export async function sendSoundSticker(sock, jid, payload, logger) {
  const upload = sock.waUploadToServer;
  if (typeof upload !== "function") {
    throw new Error("Soket media yükləyə bilmir (bağlantı hazır deyil)");
  }

  // In @lid chats our own LID must be used, otherwise the addressing is
  // malformed and WhatsApp rejects the stanza with smax-invalid (479).
  const me = sock.authState?.creds?.me || sock.user || {};
  const userJid =
    String(jid || "").endsWith("@lid") && me.lid ? me.lid : me.id;
  if (!userJid) {
    throw new Error("İstifadəçi JID-i tapılmadı (bağlantı hazır deyil)");
  }

  const stickerContent = {
    sticker: payload.webp,
    width: 512,
    height: 512,
    isAnimated: true,
    mimetype: "image/webp",
  };

  let audioMsg = null;
  let audioBytes = null;
  if (payload.ogg) {
    const prepared = await prepareWAMessageMedia(
      {
        audio: payload.ogg,
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
        seconds: Math.max(1, Math.round(payload.audioSeconds || payload.seconds || 1)),
      },
      { upload, logger, jid, mediaUploadTimeoutMs: 120000 },
    );
    audioMsg = prepared?.audioMessage || null;
    if (!audioMsg) {
      throw new Error("Səs media hazırlanmadı");
    }
    audioBytes = proto.Message.AudioMessage.encode(audioMsg).finish();
  }

  const fullMsg = await generateWAMessage(jid, stickerContent, {
    userJid,
    upload,
    logger,
    mediaUploadTimeoutMs: 120000,
  });
  if (!fullMsg?.message?.stickerMessage) {
    throw new Error("Stiker mesajı hazırlanmadı");
  }

  fullMsg.message.stickerMessage.isAnimated = true;
  fullMsg.message.stickerMessage.stickerSentTs = Date.now();

  if (audioBytes) {
    registerPendingSoundSticker(fullMsg.message.stickerMessage, {
      audioBytes,
      premium: 0,
      emojis: Array.isArray(payload.emojis) ? payload.emojis.join("") : (payload.emojis || ""),
    });
  }

  const messageId = fullMsg.key?.id || generateMessageIDV2(sock.user?.id);
  await sock.relayMessage(jid, fullMsg.message, {
    messageId,
  });

  return { messageId, withSound: Boolean(audioBytes) };
}

/**
 * Sends the sticker without sound. Used as a safety net when WhatsApp rejects
 * the sound-sticker envelope, so the user still gets a usable sticker.
 */
export async function sendPlainSticker(sock, jid, payload) {
  const sent = await sock.sendMessage(jid, {
    sticker: payload.webp,
    mimetype: "image/webp",
  });
  return { messageId: sent?.key?.id || null, withSound: false };
}

// Kept for tests/back-compat: builds the legacy audioStickerMessage envelope.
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
