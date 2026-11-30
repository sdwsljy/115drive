'use strict';

/**
 * 115's "ec115" channel: P-224 ECDH + AES-128-CBC + LZ4, used to protect the
 * upload handshake. Ported from the Go reference implementation
 * (SheltonZhu/115driver pkg/crypto/ec115/cipher.go).
 */
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { decompressBlock } = require('./lz4');

const REMOTE_PUBKEY = Buffer.from(
  '57A29257CD2320E5D6D143322FA4BB8A3CF9D3CC623EF5EDAC62B7678A89C91A' +
    '83BA800D6129F522D034C895DD2465243ADDC250953BEEBA',
  'hex'
);

const P224_SIZE = 28;
const CRC_SALT = Buffer.from('^j>WD3Kr?J2gLFjD4W2y@');
const TOKEN_VERSION = 29; // P224_SIZE + 1

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let crc = -1;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function buildPublicKey(ecdh) {
  const point = ecdh.getPublicKey(); // uncompressed: 0x04 || X || Y
  const x = point.subarray(1, 1 + P224_SIZE);
  const y = point.subarray(1 + P224_SIZE, 1 + P224_SIZE * 2);
  const prefix = y[y.length - 1] & 1 ? 0x03 : 0x02;
  return Buffer.concat([Buffer.from([TOKEN_VERSION, prefix]), x]);
}

class Ec115Cipher {
  constructor() {
    const ecdh = crypto.createECDH('secp224r1');
    ecdh.generateKeys();
    const peer = Buffer.concat([Buffer.from([0x04]), REMOTE_PUBKEY]);
    const secret = ecdh.computeSecret(peer); // 28 bytes
    this.key = secret.subarray(0, 16);
    this.iv = secret.subarray(secret.length - 16);
    this.pubKey = buildPublicKey(ecdh);
  }

  /** AES-128-CBC with PKCS#7 padding (matches the reference's ECB+XOR chain). */
  encrypt(plainText) {
    const data = Buffer.isBuffer(plainText) ? plainText : Buffer.from(plainText);
    const padLen = 16 - (data.length % 16);
    const padded = Buffer.concat([data, Buffer.alloc(padLen, padLen)]);
    const cipher = crypto.createCipheriv('aes-128-cbc', this.key, this.iv);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(padded), cipher.final()]);
  }

  /** CBC-decrypt, read the LZ4 length prefix, then decompress the block. */
  decrypt(cipherText) {
    const usable = cipherText.length - (cipherText.length % 16);
    if (usable === 0) return Buffer.alloc(0);
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.key, this.iv);
    decipher.setAutoPadding(false);
    const raw = Buffer.concat([
      decipher.update(cipherText.subarray(0, usable)),
      decipher.final(),
    ]);
    if (raw.length < 2) return Buffer.alloc(0);
    const length = raw[0] | (raw[1] << 8);
    return Buffer.from(decompressBlock(raw.subarray(2, 2 + length), 0x2000));
  }

  /** 48-byte handshake token carrying our ephemeral public key + timestamp. */
  encodeToken(timestampMs) {
    const r1 = crypto.randomBytes(1)[0];
    const r2 = crypto.randomBytes(1)[0];
    const time = Buffer.alloc(4);
    // The reference passes milliseconds and truncates to uint32.
    time.writeUInt32BE(timestampMs >>> 0, 0);

    const parts = [];
    for (let i = 0; i < 15; i++) parts.push(this.pubKey[i] ^ r1);
    parts.push(r1, 0x73 ^ r1);
    for (let i = 0; i < 3; i++) parts.push(r1);
    for (let i = 0; i < 4; i++) parts.push(r1 ^ time[3 - i]);
    for (let i = 15; i < this.pubKey.length; i++) parts.push(this.pubKey[i] ^ r2);
    parts.push(r2, 0x01 ^ r2);
    for (let i = 0; i < 3; i++) parts.push(r2);

    const tmp = Buffer.from(parts);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([CRC_SALT, tmp])), 0);
    const out = Buffer.concat([tmp, Buffer.from([crc[3], crc[2], crc[1], crc[0]])]);
    return out.toString('base64');
  }
}

module.exports = { Ec115Cipher, crc32, REMOTE_PUBKEY };
