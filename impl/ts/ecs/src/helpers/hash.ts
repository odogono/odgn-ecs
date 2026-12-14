// murmurHash, from Hero World's odgn-helpers/hash: a component definition's
// hash, so it must not change.
export const murmurHash = (data: unknown, seed = 0): string =>
  murmurhash3_32_gc(JSON.stringify(data), seed).toString(36);

export const murmurhash3_32_gc = (key: string, seed = 0): number => {
  const remainder = key.length & 3; // key.length % 4
  const bytes = key.length - remainder;
  let h1 = seed;
  const c1 = 0xcc_9e_2d_51;
  const c2 = 0x1b_87_35_93;
  let i = 0;

  while (i < bytes) {
    let k1 =
      (key.charCodeAt(i) & 0xff) |
      ((key.charCodeAt(++i) & 0xff) << 8) |
      ((key.charCodeAt(++i) & 0xff) << 16) |
      ((key.charCodeAt(++i) & 0xff) << 24);
    ++i;

    k1 =
      ((k1 & 0xff_ff) * c1 + ((((k1 >>> 16) * c1) & 0xff_ff) << 16)) &
      0xff_ff_ff_ff;
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 =
      ((k1 & 0xff_ff) * c2 + ((((k1 >>> 16) * c2) & 0xff_ff) << 16)) &
      0xff_ff_ff_ff;

    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    const h1b =
      ((h1 & 0xff_ff) * 5 + ((((h1 >>> 16) * 5) & 0xff_ff) << 16)) &
      0xff_ff_ff_ff;
    h1 =
      (h1b & 0xff_ff) + 0x6b_64 + ((((h1b >>> 16) + 0xe6_54) & 0xff_ff) << 16);
  }

  let k1 = 0;
  // the tail: 1 to 3 bytes left over after the 4-byte blocks
  if (remainder >= 3) {
    k1 ^= (key.charCodeAt(i + 2) & 0xff) << 16;
  }
  if (remainder >= 2) {
    k1 ^= (key.charCodeAt(i + 1) & 0xff) << 8;
  }
  if (remainder >= 1) {
    k1 ^= key.charCodeAt(i) & 0xff;
    k1 =
      ((k1 & 0xff_ff) * c1 + ((((k1 >>> 16) * c1) & 0xff_ff) << 16)) &
      0xff_ff_ff_ff;
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 =
      ((k1 & 0xff_ff) * c2 + ((((k1 >>> 16) * c2) & 0xff_ff) << 16)) &
      0xff_ff_ff_ff;
    h1 ^= k1;
  }

  h1 ^= key.length;
  h1 ^= h1 >>> 16;
  h1 =
    ((h1 & 0xff_ff) * 0x85_eb_ca_6b +
      ((((h1 >>> 16) * 0x85_eb_ca_6b) & 0xff_ff) << 16)) &
    0xff_ff_ff_ff;
  h1 ^= h1 >>> 13;
  h1 =
    ((h1 & 0xff_ff) * 0xc2_b2_ae_35 +
      ((((h1 >>> 16) * 0xc2_b2_ae_35) & 0xff_ff) << 16)) &
    0xff_ff_ff_ff;
  h1 ^= h1 >>> 16;

  return h1 >>> 0; // unsigned 32‑bit
};
