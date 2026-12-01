/**
 * Ogg/Opus container writer (RFC 3533 pages, RFC 7845 mapping).
 *
 * WebCodecs can encode Opus packets but produces no container, so the packets
 * are packed here: BOS page with `OpusHead`, a `OpusTags` page, then audio
 * pages with granule positions and an EOS flag.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 0x80000000 ? ((value << 1) ^ 0x04c11db7) >>> 0 : (value << 1) >>> 0;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function writeU32(target: Uint8Array, offset: number, value: number) {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function writeU64(target: Uint8Array, offset: number, value: number) {
  writeU32(target, offset, value >>> 0);
  writeU32(target, offset + 4, Math.floor(value / 2 ** 32) >>> 0);
}

function buildPage(
  serial: number,
  sequence: number,
  headerType: number,
  granule: number,
  packets: Uint8Array[],
): Uint8Array {
  const lacing: number[] = [];
  for (const packet of packets) {
    let remaining = packet.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining);
  }

  const payloadLength = packets.reduce((sum, packet) => sum + packet.length, 0);
  const page = new Uint8Array(27 + lacing.length + payloadLength);
  page[0] = 0x4f; // O
  page[1] = 0x67; // g
  page[2] = 0x67; // g
  page[3] = 0x53; // S
  page[4] = 0; // stream structure version
  page[5] = headerType;
  writeU64(page, 6, granule);
  writeU32(page, 14, serial);
  writeU32(page, 18, sequence);
  writeU32(page, 22, 0);
  page[26] = lacing.length;
  page.set(lacing, 27);

  let offset = 27 + lacing.length;
  for (const packet of packets) {
    page.set(packet, offset);
    offset += packet.length;
  }

  writeU32(page, 22, crc32(page));
  return page;
}

function opusHead(channels: number, sampleRate = 48000, preSkip = 312): Uint8Array {
  const head = new Uint8Array(19);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // OpusHead
  head[8] = 1; // version
  head[9] = channels;
  head[10] = preSkip & 0xff;
  head[11] = (preSkip >> 8) & 0xff;
  writeU32(head, 12, sampleRate);
  head[16] = 0; // output gain
  head[17] = 0;
  head[18] = 0; // channel mapping family
  return head;
}

function opusTags(vendor = "Sound Sticker"): Uint8Array {
  const name = new TextEncoder().encode(vendor);
  const tags = new Uint8Array(8 + 4 + name.length + 4);
  tags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // OpusTags
  writeU32(tags, 8, name.length);
  tags.set(name, 12);
  writeU32(tags, 12 + name.length, 0);
  return tags;
}

export type OpusPacket = { data: Uint8Array; granule: number };

export function buildOggOpus(
  packets: OpusPacket[],
  channels: number,
  serial = (Math.random() * 0xffffffff) >>> 0,
): Uint8Array {
  const pages: Uint8Array[] = [];
  let sequence = 0;

  pages.push(buildPage(serial, sequence++, 0x02, 0, [opusHead(channels)]));
  pages.push(buildPage(serial, sequence++, 0x00, 0, [opusTags()]));

  const groupSize = 50;
  for (let i = 0; i < packets.length; i += groupSize) {
    const group = packets.slice(i, i + groupSize);
    const isLast = i + groupSize >= packets.length;
    pages.push(
      buildPage(
        serial,
        sequence++,
        isLast ? 0x04 : 0x00,
        group[group.length - 1].granule,
        group.map((packet) => packet.data),
      ),
    );
  }

  const total = pages.reduce((sum, page) => sum + page.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const page of pages) {
    out.set(page, offset);
    offset += page.length;
  }
  return out;
}
