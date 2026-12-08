'use strict';

/**
 * Offline unit tests for the crypto/encoding primitives. Run with:
 *   node backend/tests/unit.test.js
 */
const assert = require('node:assert');
const crypto = require('node:crypto');

const { decompressBlock } = require('../lib/lz4');
const m115 = require('../lib/crypto-m115');
const { Ec115Cipher, crc32 } = require('../lib/crypto-ec115');
const { RateLimiter, TtlCache, Semaphore, isThrottleError } = require('../lib/ratelimit');
const { Api115, sanitizeUserAgent } = require('../lib/api115');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('lz4: literal-only block', () => {
  const text = Buffer.from('hello lz4 block world, no matches here');
  const token = 0xf0;
  const block = Buffer.concat([Buffer.from([token, text.length - 15]), text]);
  assert.deepStrictEqual(Buffer.from(decompressBlock(block, 128)), text);
});

test('lz4: literal + overlapping match', () => {
  // "abc" + match(offset=3, len=15) => "abcabcabcabcabcabc"
  const block = Buffer.from([0x3b, 0x61, 0x62, 0x63, 0x03, 0x00]);
  assert.strictEqual(decompressBlock(block, 64).toString(), 'abcabcabcabcabcabc');
});

test('lz4: rejects bad offset', () => {
  const block = Buffer.from([0x10, 0x61, 0x00, 0x00]);
  assert.throws(() => decompressBlock(block, 64), /bad match offset/);
});

test('m115: encode produces 128-byte RSA blocks', () => {
  // Note: encode (public exponent) and decode (public exponent again) are not
  // inverses — 115 signs responses with the private key, so a client can only
  // verify/decode them with the public key. We therefore assert structure.
  for (const len of [1, 16, 100, 117, 200, 300]) {
    const input = crypto.randomBytes(len);
    const encoded = m115.encode(input, crypto.randomBytes(16));
    const raw = Buffer.from(encoded, 'base64');
    const expectedBlocks = Math.ceil((16 + len) / 117);
    assert.strictEqual(raw.length, expectedBlocks * 128, `len=${len}`);
  }
});

test('m115: decode tolerates junk without throwing', () => {
  const out = m115.decode(crypto.randomBytes(256).toString('base64'), crypto.randomBytes(16));
  assert.ok(Buffer.isBuffer(out));
});

test('m115: xorTransform matches reference modulo layout', () => {
  const data = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const key = Buffer.from([0xaa, 0xbb]);
  const copy = Buffer.from(data);
  m115.xorTransform(copy, key);
  // bytes 0..1 use key index 0..1, remaining bytes continue cyclically
  const expected = Buffer.from([
    data[0] ^ 0xaa, data[1] ^ 0xbb,
    data[2] ^ 0xaa, data[3] ^ 0xbb, data[4] ^ 0xaa, data[5] ^ 0xbb,
    data[6] ^ 0xaa, data[7] ^ 0xbb, data[8] ^ 0xaa, data[9] ^ 0xbb,
  ]);
  assert.deepStrictEqual(copy, expected);
});

test('m115: xorTransform uses (i - mod) indexing after the first block', () => {
  // len%4 == 2，且 keySize(16) 不整除 mod(2)：这一位才能区分
  // key[i % keySize] 与参考实现的 key[(i - mod) % keySize]。
  const key = Buffer.from(Array.from({ length: 16 }, (_, i) => i + 1));
  const data = Buffer.alloc(42);
  const copy = Buffer.from(data);
  m115.xorTransform(copy, key);
  assert.strictEqual(copy[18], key[0], 'i=18 → (18-2)%16 = 0');
  assert.notStrictEqual(copy[18], key[2]);
});

test('ec115: token is 48 bytes and carries version prefix', () => {
  const cipher = new Ec115Cipher();
  const token = Buffer.from(cipher.encodeToken(Date.now()), 'base64');
  assert.strictEqual(token.length, 48);
  assert.strictEqual(token[0] ^ token[15], 29, 'first 15 bytes hide version 29');
});

test('ec115: encrypt/decrypt roundtrip with lz4 length prefix', () => {
  const cipher = new Ec115Cipher();
  const text = Buffer.from('a=1&b=2&filename=test.mkv');
  const literalBlock = Buffer.concat([Buffer.from([0xf0, text.length - 15]), text]);
  const payload = Buffer.concat([
    Buffer.from([literalBlock.length & 0xff, literalBlock.length >> 8]),
    literalBlock,
  ]);
  const encrypted = cipher.encrypt(payload);
  assert.strictEqual(encrypted.length % 16, 0);
  assert.deepStrictEqual(Buffer.from(cipher.decrypt(encrypted)), text);
});

test('ec115: crc32 of empty buffer is 0', () => {
  assert.strictEqual(crc32(Buffer.alloc(0)), 0);
});

// ------------------------------------------------------------ 风控保护层

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('ratelimit: enforces minimum interval between starts', async () => {
  const limiter = new RateLimiter({ concurrency: 2, minIntervalMs: 60, maxPerMinute: 1000 });
  const starts = [];
  await Promise.all(
    [0, 1, 2].map(() =>
      limiter.run(async () => {
        starts.push(Date.now());
      })
    )
  );
  assert.ok(starts[1] - starts[0] >= 45, `gap1 ${starts[1] - starts[0]}`);
  assert.ok(starts[2] - starts[1] >= 45, `gap2 ${starts[2] - starts[1]}`);
});

test('ratelimit: never exceeds concurrency', async () => {
  const limiter = new RateLimiter({ concurrency: 2, minIntervalMs: 0, maxPerMinute: 1000 });
  let active = 0;
  let peak = 0;
  await Promise.all(
    [0, 1, 2, 3, 4].map(() =>
      limiter.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(30);
        active -= 1;
      })
    )
  );
  assert.strictEqual(peak, 2);
});

test('ratelimit: serial job waits for in-flight requests', async () => {
  const limiter = new RateLimiter({ concurrency: 3, minIntervalMs: 0, maxPerMinute: 1000 });
  let readers = 0;
  let writerStartedAt = 0;
  const reader = () =>
    limiter.run(async () => {
      readers += 1;
      await sleep(40);
      readers -= 1;
    });
  // 先让 readers 占住在途槽位，再排 writer：序列化语义要求 writer 等它们结束。
  const readersDone = [reader(), reader(), reader()];
  await sleep(5);
  const writer = limiter.run(
    async () => {
      writerStartedAt = Date.now();
      assert.strictEqual(readers, 0, 'writer overlapped a read request');
    },
    { serial: true }
  );
  await Promise.all([...readersDone, writer]);
  assert.ok(writerStartedAt > 0);
});

test('ratelimit: penalize pauses dispatch', async () => {
  const limiter = new RateLimiter({ concurrency: 1, minIntervalMs: 0, maxPerMinute: 1000 });
  const t0 = Date.now();
  limiter.penalize(80, 'too frequent');
  await limiter.run(async () => {});
  assert.ok(Date.now() - t0 >= 60, `waited ${Date.now() - t0}ms`);
  assert.ok(limiter.snapshot().stats.throttled === 1);
});

test('ratelimit: minute budget caps request count', async () => {
  const limiter = new RateLimiter({ concurrency: 4, minIntervalMs: 0, maxPerMinute: 6 });
  let done = 0;
  const promises = [];
  for (let i = 0; i < 8; i++) {
    promises.push(
      limiter.run(async () => {
        done += 1;
      })
    );
  }
  await sleep(150);
  // 预算内只能派出 6 个，剩下 2 个必须还在队列里等下一个窗口。
  assert.strictEqual(done, 6, `dispatched ${done} within the budget`);
  assert.strictEqual(limiter.snapshot().pending, 2);
  limiter.abortAll(new Error('dropped in test'));
  await Promise.allSettled(promises);
});

test('cache: respects ttl and prefix invalidation', async () => {
  const cache = new TtlCache(10);
  cache.set('files:1', 'a', 30);
  cache.set('dir:1', 'b', 1000);
  assert.strictEqual(cache.get('files:1'), 'a');
  await sleep(40);
  assert.strictEqual(cache.get('files:1'), undefined);
  assert.strictEqual(cache.get('dir:1'), 'b');
  cache.deletePrefix('dir:');
  assert.strictEqual(cache.get('dir:1'), undefined);
});

test('semaphore: limits concurrent work', async () => {
  const sem = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    [0, 1, 2, 3, 4].map(() =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(20);
        active -= 1;
      })
    )
  );
  assert.strictEqual(peak, 2);
  assert.strictEqual(sem.active, 0);
});

test('throttle detection: codes, status and messages', () => {
  assert.ok(isThrottleError({ code: 911, message: 'x' }));
  assert.ok(isThrottleError({ status: 429, message: 'HTTP 429' }));
  assert.ok(isThrottleError({ message: '请求过于频繁，请稍后再试' }));
  assert.ok(!isThrottleError({ code: 401, message: '登录已失效' }));
  assert.ok(!isThrottleError(null));
});

test('api115: cached() de-duplicates concurrent requests', async () => {
  const api = new Api115({ cookie: {} });
  let calls = 0;
  const fn = async () => {
    calls += 1;
    await sleep(30);
    return { n: calls };
  };
  const [a, b] = await Promise.all([api.cached('files:k', 1000, fn), api.cached('files:k', 1000, fn)]);
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(a, b);
  api.invalidate();
  await api.cached('files:k', 1000, fn);
  assert.strictEqual(calls, 2);
});

test('api115: 播放器 UA 清理控制字符，超长 UA 直接弃用而不是截断', () => {
  assert.equal(sanitizeUserAgent('  Emby/4.8.0.0\r\nX-Test: 1  '), 'Emby/4.8.0.0 X-Test: 1');
  assert.equal(sanitizeUserAgent(''), '');
  assert.equal(sanitizeUserAgent(null), '');
  // 超长时截断会让「换链用的 UA」和播放器真正发出的 UA 不一致，只能整体弃用。
  assert.equal(sanitizeUserAgent('a'.repeat(513)), '');
  assert.equal(sanitizeUserAgent('a'.repeat(512)).length, 512);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL ${name}\n     ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
