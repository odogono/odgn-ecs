import { deflateRawSync, inflateRawSync } from 'node:zlib';

export type ZipEntryInput = {
  data: Buffer | string;
  name: string;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (data: Buffer): number => {
  let c = 0xff_ff_ff_ff;
  for (const byte of data) {
    c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xff_ff_ff_ff) >>> 0;
};

/**
 * Builds a deterministic standard ZIP archive (used for `.vsix` packages).
 * Entries are sorted by UTF-8 path and stamped with DOS time 0 (1980-01-01) so
 * identical inputs always produce identical bytes.
 */
export const createZip = (entries: readonly ZipEntryInput[]): Buffer => {
  const sorted = [...entries].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw =
      typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : entry.data;
    const compressed = deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04_03_4b_50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed (2.0)
    local.writeUInt16LE(0x08_00, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x00_21, 12); // mod date: 1980-01-01
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02_01_4b_50, 0); // central dir signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x08_00, 8); // UTF-8 filename flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x00_21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06_05_4b_50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
};

/** Reads all entries from a ZIP archive created by `createZip` or standard zip tools. */
export const readZip = (archive: Buffer): Map<string, Buffer> => {
  // Locate End of Central Directory (EOCD) signature scanning backwards.
  let eocdOffset = -1;
  for (
    let i = archive.length - 22;
    i >= Math.max(0, archive.length - 65_557);
    i--
  ) {
    if (archive.readUInt32LE(i) === 0x06_05_4b_50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: missing EOCD record');
  }
  const entryCount = archive.readUInt16LE(eocdOffset + 10);
  let cdPos = archive.readUInt32LE(eocdOffset + 16);

  const files = new Map<string, Buffer>();
  for (let i = 0; i < entryCount; i++) {
    if (archive.readUInt32LE(cdPos) !== 0x02_01_4b_50) {
      throw new Error('Invalid ZIP archive: corrupt central directory entry');
    }
    const method = archive.readUInt16LE(cdPos + 10);
    const expectedCrc = archive.readUInt32LE(cdPos + 16);
    const compressedSize = archive.readUInt32LE(cdPos + 20);
    const nameLen = archive.readUInt16LE(cdPos + 28);
    const extraLen = archive.readUInt16LE(cdPos + 30);
    const commentLen = archive.readUInt16LE(cdPos + 32);
    const localOffset = archive.readUInt32LE(cdPos + 42);
    const name = archive
      .subarray(cdPos + 46, cdPos + 46 + nameLen)
      .toString('utf8');
    cdPos += 46 + nameLen + extraLen + commentLen;

    if (archive.readUInt32LE(localOffset) !== 0x04_03_4b_50) {
      throw new Error(`Invalid ZIP archive: corrupt local header for ${name}`);
    }
    const localNameLen = archive.readUInt16LE(localOffset + 26);
    const localExtraLen = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = archive.subarray(dataStart, dataStart + compressedSize);
    const data =
      method === 0
        ? Buffer.from(payload)
        : method === 8
          ? inflateRawSync(payload)
          : (() => {
              throw new Error(`Unsupported ZIP compression method ${method}`);
            })();
    if (crc32(data) !== expectedCrc) {
      throw new Error(`CRC mismatch for ${name}`);
    }
    files.set(name, data);
  }
  return files;
};
