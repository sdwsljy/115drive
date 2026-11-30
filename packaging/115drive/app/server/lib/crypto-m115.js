'use strict';

/**
 * "m115" payload obfuscation used by 115's web endpoints (download url,
 * offline tasks). Ported 1:1 from the Go reference implementation
 * (SheltonZhu/115driver pkg/crypto/m115).
 *
 * The scheme is not real public-key encryption: both directions run the same
 * modular exponentiation with the published modulus/exponent, then strip or
 * apply a fixed XOR mask. We replicate it exactly, quirks included, because
 * the server is the source of truth.
 */
const crypto = require('node:crypto');

const MODULUS_HEX =
  '8686980c0f5a24c4b9d43020cd2c22703ff3f450756529058b1cf88f09b86021' +
  '36477198a6e2683149659bd122c33592fdb5ad47944ad1ea4d36c6b172aad633' +
  '8c3bb6ac6227502d010993ac967d1aef00f0c8e038de2e4d3bc2ec368af2e9f1' +
  '0a6f1eda4f7262f136420c07c331b871bf139f74f3010e3c4fe57df3afb71683';

const N = BigInt('0x' + MODULUS_HEX);
const E = BigInt('0x10001');
const KEY_LENGTH = 128; // N is 1024 bit

const XOR_KEY_SEED = Buffer.from([
  0xf0, 0xe5, 0x69, 0xae, 0xbf, 0xdc, 0xbf, 0x8a,
  0x1a, 0x45, 0xe8, 0xbe, 0x7d, 0xa6, 0x73, 0xb8,
  0xde, 0x8f, 0xe7, 0xc4, 0x45, 0xda, 0x86, 0xc4,
  0x9b, 0x64, 0x8b, 0x14, 0x6a, 0xb4, 0xf1, 0xaa,
  0x38, 0x01, 0x35, 0x9e, 0x26, 0x69, 0x2c, 0x86,
  0x00, 0x6b, 0x4f, 0xa5, 0x36, 0x34, 0x62, 0xa6,
  0x2a, 0x96, 0x68, 0x18, 0xf2, 0x4a, 0xfd, 0xbd,
  0x6b, 0x97, 0x8f, 0x4d, 0x8f, 0x89, 0x13, 0xb7,
  0x6c, 0x8e, 0x93, 0xed, 0x0e, 0x0d, 0x48, 0x3e,
  0xd7, 0x2f, 0x88, 0xd8, 0xfe, 0xfe, 0x7e, 0x86,
  0x50, 0x95, 0x4f, 0xd1, 0xeb, 0x83, 0x26, 0x34,
  0xdb, 0x66, 0x7b, 0x9c, 0x7e, 0x9d, 0x7a, 0x81,
  0x32, 0xea, 0xb6, 0x33, 0xde, 0x3a, 0xa9, 0x59,
  0x34, 0x66, 0x3b, 0xaa, 0xba, 0x81, 0x60, 0x48,
  0xb9, 0xd5, 0x81, 0x9c, 0xf8, 0x6c, 0x84, 0x77,
  0xff, 0x54, 0x78, 0x26, 0x5f, 0xbe, 0xe8, 0x1e,
  0x36, 0x9f, 0x34, 0x80, 0x5c, 0x45, 0x2c, 0x9b,
  0x76, 0xd5, 0x1b, 0x8f, 0xcc, 0xc3, 0xb8, 0xf5,
]);

const XOR_CLIENT_KEY = Buffer.from([0x78, 0x06, 0xad, 0x4c, 0x33, 0x86, 0x5d, 0x18, 0x4c, 0x01, 0x3f, 0x46]);

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function bufferToBigInt(buf) {
  return buf.length === 0 ? 0n : BigInt('0x' + buf.toString('hex'));
}

function bigIntToBuffer(value, length) {
  let hex = value.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const raw = Buffer.from(hex, 'hex');
  if (raw.length === length) return raw;
  if (raw.length > length) return raw.subarray(raw.length - length);
  return Buffer.concat([Buffer.alloc(length - raw.length), raw]);
}

/** Decrypt side: per-block exponentiation, then strip PKCS#1 v1.5 padding. */
function rsaApplyDecode(input) {
  const parts = [];
  for (let offset = 0; offset < input.length; offset += KEY_LENGTH) {
    const block = input.subarray(offset, Math.min(offset + KEY_LENGTH, input.length));
    const value = modPow(bufferToBigInt(block), E, N);
    const raw = bigIntToBuffer(value, KEY_LENGTH);
    // The reference walks the raw block and emits everything after the first
    // zero byte it finds at index > 0 (the padding terminator).
    let start = -1;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0 && i !== 0) {
        start = i + 1;
        break;
      }
    }
    if (start !== -1) parts.push(raw.subarray(start));
  }
  return Buffer.concat(parts);
}

/**
 * Encrypt side: random PKCS#1 v1.5 style padding, then the obfuscation pass.
 * Mirrors rsaEncryptSlice in the reference (padding bytes are `rand % 0xff + 1`
 * so no zero can appear in the padding).
 */
function rsaTransformForEncode(input) {
  const out = [];
  for (let offset = 0; offset < input.length; offset += KEY_LENGTH - 11) {
    const chunk = input.subarray(offset, Math.min(offset + KEY_LENGTH - 11, input.length));
    const padSize = KEY_LENGTH - chunk.length - 3;
    const block = Buffer.alloc(KEY_LENGTH);
    block[0] = 0;
    block[1] = 2;
    const pad = crypto.randomBytes(padSize);
    for (let i = 0; i < padSize; i++) block[2 + i] = (pad[i] % 0xff) + 0x01;
    block[padSize + 2] = 0;
    chunk.copy(block, padSize + 3);
    const value = modPow(bufferToBigInt(block), E, N);
    out.push(bigIntToBuffer(value, KEY_LENGTH));
  }
  return Buffer.concat(out);
}

function xorDeriveKey(seed, size) {
  const key = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    key[i] = (seed[i] + XOR_KEY_SEED[size * i]) & 0xff;
    key[i] ^= XOR_KEY_SEED[size * (size - i - 1)];
  }
  return key;
}

function xorTransform(data, key) {
  const dataSize = data.length;
  const keySize = key.length;
  const mod = dataSize % 4;
  for (let i = 0; i < mod; i++) data[i] ^= key[i % keySize];
  for (let i = mod; i < dataSize; i++) data[i] ^= key[(i - mod) % keySize];
}

function reverseBytes(buf) {
  return buf.reverse();
}

function generateKey() {
  return crypto.randomBytes(16);
}

function encode(jsonBytes, key) {
  const buf = Buffer.alloc(16 + jsonBytes.length);
  key.copy(buf, 0);
  Buffer.from(jsonBytes).copy(buf, 16);
  const body = buf.subarray(16);
  xorTransform(body, xorDeriveKey(key, 4));
  reverseBytes(body);
  xorTransform(body, XOR_CLIENT_KEY);
  return rsaTransformForEncode(buf).toString('base64');
}

function decode(encoded, key) {
  const raw = rsaApplyDecode(Buffer.from(encoded, 'base64'));
  const head = raw.subarray(0, 16);
  const output = Buffer.from(raw.subarray(16));
  xorTransform(output, xorDeriveKey(head, 12));
  reverseBytes(output);
  xorTransform(output, xorDeriveKey(key, 4));
  return output;
}

module.exports = { generateKey, encode, decode, xorTransform, xorDeriveKey, rsaApplyDecode };
