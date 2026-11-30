'use strict';

/**
 * LZ4 block-format decoder (no frame header), used by 115's upload API.
 *
 * The upload handshake encrypts `ECB`-ish CBC blocks whose plaintext is a
 * 2-byte little-endian length followed by an LZ4 block. Node has no LZ4, and
 * the format is small enough to implement directly.
 *
 * 输入被截断时必须抛错：静默返回半截 JSON 会让上层把“解析失败”当成
 * “115 返回了奇怪的东西”，很难排查。
 */
function decompressBlock(src, destSize) {
  const capacity = destSize || Math.max(256, src.length * 4);
  const out = Buffer.allocUnsafe(capacity);
  let outPos = 0;
  let i = 0;
  const n = src.length;

  while (i < n) {
    const token = src[i++];
    let literalLength = token >>> 4;

    if (literalLength === 15) {
      for (;;) {
        if (i >= n) throw new Error('lz4: truncated literal length');
        const b = src[i++];
        literalLength += b;
        if (b !== 255) break;
      }
    }

    if (literalLength > 0) {
      if (i + literalLength > n) throw new Error('lz4: literal overrun');
      if (outPos + literalLength > out.length) {
        throw new Error(`lz4: output overrun (need ${outPos + literalLength}, have ${out.length})`);
      }
      src.copy(out, outPos, i, i + literalLength);
      i += literalLength;
      outPos += literalLength;
    }

    if (i >= n) break;

    if (i + 2 > n) throw new Error('lz4: truncated offset');
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    if (offset === 0 || offset > outPos) throw new Error('lz4: bad match offset');

    let matchLength = token & 0x0f;
    if (matchLength === 15) {
      for (;;) {
        if (i >= n) throw new Error('lz4: truncated match length');
        const b = src[i++];
        matchLength += b;
        if (b !== 255) break;
      }
    }
    matchLength += 4;

    if (outPos + matchLength > out.length) {
      throw new Error(`lz4: output overrun (need ${outPos + matchLength}, have ${out.length})`);
    }
    let from = outPos - offset;
    for (let k = 0; k < matchLength; k++) {
      out[outPos++] = out[from++];
    }
  }

  return out.subarray(0, outPos);
}

module.exports = { decompressBlock };
