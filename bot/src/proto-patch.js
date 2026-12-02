/**
 * Baileys' generated WAProto has no `Message.audioStickerMessage` (field 134)
 * and no `StickerMessage.audioMessage` (field 26), so a sound sticker cannot be
 * encoded with it as-is. Rewriting the vendor file is brittle; instead we wrap
 * the two generated encoders and append the missing fields. Protobuf fields may
 * legally arrive in any order, so appending at the end of the writer is fine.
 *
 * Message.audioStickerMessage = 134 -> (134 << 3) | 2 = 1074
 * StickerMessage.audioMessage = 26  -> (26  << 3) | 2 = 210
 */

const AUDIO_STICKER_FIELD = 134 * 8 + 2;
const STICKER_AUDIO_FIELD = 26 * 8 + 2;

export function patchSoundStickerProto(proto) {
  if (proto.__soundStickerPatched) {
    return proto;
  }

  const Message = proto.Message;
  const StickerMessage = Message.StickerMessage;

  if (typeof StickerMessage.audioMessage === "undefined") {
    StickerMessage.prototype.audioMessage = null;
  }

  const STICKER_PREMIUM_FIELD = 24 * 8 + 0;
  const STICKER_EMOJIS_FIELD = 25 * 8 + 2;

  const stickerEncode = StickerMessage.encode;
  StickerMessage.encode = function encodeWithAudio(message, writer) {
    const out = stickerEncode.call(this, message, writer);
    // WhatsApp sound stickers carry premium=0 and the emoji list on the sticker node.
    out.uint32(STICKER_PREMIUM_FIELD).uint32(0);
    const emojis = Array.isArray(message?.emojis)
      ? message.emojis.join("")
      : (message?.emojis ?? null);
    if (emojis) {
      out.uint32(STICKER_EMOJIS_FIELD).string(String(emojis));
    }
    if (message?.audioMessage != null) {
      Message.AudioMessage.encode(message.audioMessage, out.uint32(STICKER_AUDIO_FIELD).fork()).ldelim();
    }
    return out;
  };

  const messageEncode = Message.encode;
  Message.encode = function encodeWithAudioSticker(message, writer) {
    const out = messageEncode.call(this, message, writer);
    if (message?.audioStickerMessage != null) {
      Message.FutureProofMessage.encode(
        message.audioStickerMessage,
        out.uint32(AUDIO_STICKER_FIELD).fork(),
      ).ldelim();
    }
    return out;
  };

  Object.defineProperty(proto, "__soundStickerPatched", { value: true, enumerable: false });
  return proto;
}

/** Reads top-level protobuf fields, for tests and for debugging a payload. */
export function readFieldNumbers(bytes) {
  const fields = [];
  let i = 0;
  const varint = () => {
    let result = 0;
    let shift = 0;
    let byte = 0;
    do {
      byte = bytes[i++];
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return result;
  };
  while (i < bytes.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    field > 0 && (wire === 0 || wire === 2 || wire === 5 || wire === 1) ? fields.push({ field, wire }) : null;
    if (wire === 0) {
      varint();
    } else if (wire === 2) {
      const length = varint();
      i += length;
    } else if (wire === 5) {
      i += 4;
    } else if (wire === 1) {
      i += 8;
    } else {
      throw new Error(`Naməlum protobuf wire type: ${wire}`);
    }
  }
  return fields;
}
