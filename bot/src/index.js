import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";
import "dotenv/config";
import { convertToSoundSticker } from "./convert.js";
import { sendPlainSticker, sendSoundSticker } from "./send.js";

const COMMAND = (process.env.COMMAND || ".ssticker").toLowerCase();
const AUTH_DIR = process.env.AUTH_DIR || "auth";
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || "").replace(/[^\d]/g, "");
const MAX_SECONDS = Number(process.env.MAX_SECONDS || 10);
// Default: keep the whole clip. A shorter sticker is only used when even the
// lowest settings cannot fit 495 KB.
const MIN_SECONDS = Math.max(0.5, Number(process.env.MIN_SECONDS) || MAX_SECONDS);
const QUALITY_FLOOR = Math.min(90, Math.max(1, Number(process.env.QUALITY_FLOOR) || 18));
const FPS_FLOOR = Math.min(30, Math.max(1, Number(process.env.FPS_FLOOR) || 8));
const WITH_SOUND = process.env.WITH_SOUND !== "false";
const PACK = process.env.STICKER_PACK || "Sound Sticker";
const AUTHOR = process.env.STICKER_AUTHOR || "paralygma";
const SELF_CHAT_ANY_VIDEO = process.env.SELF_CHAT_ANY_VIDEO !== "false";
const EMOJIS = (process.env.EMOJIS || "🎵").split(/[\s,]+/).filter(Boolean);

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// WhatsApp can deliver the same message more than once (reconnect, history
// sync). Convert and send each message id only once.
const SEEN_LIMIT = 500;
const MAX_MESSAGE_AGE_MS = 5 * 60 * 1000;
const seen = new Map();

function isNewMessage(msg) {
  const id = msg?.key?.id;
  if (!id) return true;
  if (seen.has(id)) return false;
  seen.set(id, Date.now());
  if (seen.size > SEEN_LIMIT) {
    seen.delete(seen.keys().next().value);
  }
  return true;
}

function isStale(msg) {
  const stamp = Number(msg?.messageTimestamp) * 1000;
  return stamp > 0 && Date.now() - stamp > MAX_MESSAGE_AGE_MS;
}

function extractVideo(message) {
  const content = normalizeMessageContent(message);
  if (!content) {
    return null;
  }
  if (content.videoMessage) {
    return { media: content.videoMessage, caption: content.videoMessage.caption || "", kind: "video" };
  }
  if (content.documentMessage?.mimetype?.startsWith("video/")) {
    return { media: content.documentMessage, caption: content.documentMessage.caption || "", kind: "document" };
  }
  return null;
}

function isTrigger(caption) {
  return String(caption || "").trim().toLowerCase().startsWith(COMMAND);
}

async function react(sock, jid, key, text) {
  try {
    await sock.sendMessage(jid, { react: { text, key } });
  } catch {
    /* reactions are cosmetic */
  }
}

async function handle(sock, msg) {
  if (!msg.message) {
    return;
  }
  const video = extractVideo(msg.message);
  if (!video) {
    const text = normalizeMessageContent(msg.message)?.conversation ||
      normalizeMessageContent(msg.message)?.extendedTextMessage?.text ||
      "";
    if (isTrigger(text) && msg.key?.fromMe) {
      await sock
        .sendMessage(
          msg.key.remoteJid,
          {
            text:
              `Videonu göndər, caption-a ${COMMAND} yaz.\n` +
              "Bot onu 512×512 animasiyalı stikerə çevirib səsli göndərəcək.",
          },
          { quoted: msg },
        )
        .catch(() => {});
    }
    return;
  }

  const jid = msg.key.remoteJid;
  const selfJids = [sock.user?.id, sock.user?.lid, sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.lid]
    .filter(Boolean)
    .map((value) => jidNormalizedUser(value));
  const fromSelfChat = selfJids.includes(jidNormalizedUser(jid));
  const triggered = isTrigger(video.caption) || (fromSelfChat && SELF_CHAT_ANY_VIDEO);
  if (!triggered) {
    return;
  }

  console.log(`\n▶ ${video.kind} · ${(video.media.fileLength || 0) / 1024 | 0} KB · səs: ${WITH_SOUND}`);
  await react(sock, jid, msg.key, "⏳");

  let tempPath = null;
  try {
    const buffer = await downloadMediaMessage(msg, "buffer", {});
    if (!buffer?.length) {
      throw new Error("Video endirilə bilmədi");
    }
    await mkdir(".tmp", { recursive: true });
    tempPath = join(".tmp", `in-${Date.now()}.mp4`);
    await writeFile(tempPath, buffer);

    const sticker = await convertToSoundSticker(tempPath, {
      maxSeconds: MAX_SECONDS,
      minSeconds: MIN_SECONDS,
      qualityFloor: QUALITY_FLOOR,
      fpsFloor: FPS_FLOOR,
      withSound: WITH_SOUND,
      pack: PACK,
      author: AUTHOR,
      emojis: EMOJIS,
      log: (label) => process.stdout.write(`\r  ${label}          `),
    });

    let sent;
    try {
      sent = await sendSoundSticker(
        sock,
        jid,
        {
          webp: sticker.webp,
          ogg: sticker.ogg,
          seconds: sticker.seconds,
          audioSeconds: sticker.audioSeconds,
          emojis: EMOJIS,
        },
        logger,
      );
    } catch (error) {
      if (!sticker.ogg) {
        throw error;
      }
      // The server occasionally refuses the sound-sticker envelope (479
      // smax-invalid). A silent sticker is far better than no sticker.
      console.error(`\n  səsli stiker rədd olundu: ${error?.message || error}`);
      console.error("  səssiz stiker kimi yenidən göndərilir");
      sent = await sendPlainSticker(sock, jid, { webp: sticker.webp });
      await sock
        .sendMessage(
          jid,
          {
            text:
              "Səs əlavə olunmadı (WhatsApp səsli stikeri qəbul etmədi) — stiker səssiz göndərildi.\n" +
              "Alıcının WhatsApp-ı səsli stikerləri dəstəkləməlidir: Android beta 2.26.47+, iOS 26.46.10+.",
          },
          { quoted: msg },
        )
        .catch(() => {});
    }

    console.log(
      `\r  hazır: ${(sticker.webp.length / 1024).toFixed(0)} KB webp · ` +
        `${sticker.ogg ? (sticker.ogg.length / 1024).toFixed(0) + " KB ogg" : "səssiz"} · ` +
        `${sticker.seconds.toFixed(1)} san · ${sticker.fps} fps · q${sticker.quality}` +
        `${sticker.blur ? ` · yumşaltma ${sticker.blur}` : ""} · ` +
        `${sent.withSound ? "səsli stiker" : "səssiz stiker (fallback)"} göndərildi`,
    );
    await react(sock, jid, msg.key, "✅");
  } catch (error) {
    console.error(`\n✗ ${error?.message || error}`);
    await react(sock, jid, msg.key, "❌");
  }
}

async function start() {
  await mkdir(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    browser: ["Sound Sticker", "Desktop", "1.0.0"],
  });

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    // "append" is history/offline sync; converting old videos there sends
    // duplicate stickers. Only live messages are handled.
    if (type !== "notify") {
      return;
    }
    for (const msg of messages) {
      if (!msg?.message || isStale(msg) || !isNewMessage(msg)) {
        continue;
      }
      void handle(sock, msg);
    }
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && !PAIRING_NUMBER) {
      console.log("\nWhatsApp → Bağlı cihazlar → Cihaz bağla seçib bu QR-ı skan et:\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      console.log(`\n✓ Bağlandı: ${sock.user?.id}. İndi hər hansı çata video göndər, caption-a "${COMMAND}" yaz.`);
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log("✗ Cihaz çıxarılıb. auth/ qovluğunu silib yenidən işə sal.");
        process.exit(1);
      }
      console.log("… bağlantı kəsildi, yenidən qoşuluram");
      await sleep(2000);
      await start();
    }
  });

  if (PAIRING_NUMBER && !sock.authState.creds.registered) {
    await sleep(1500);
    const code = await sock.requestPairingCode(PAIRING_NUMBER);
    console.log(`\nTelefonda: WhatsApp → Bağlı cihazlar → Cihaz bağla → Telefon nömrəsi ilə bağla\nKod: ${code}\n`);
  }
}

process.on("unhandledRejection", (error) => {
  console.error("Gözlənilməyən xəta:", error?.message || error);
});

await start();
