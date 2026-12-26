'use strict';

// review P1-5 回归：概览超时/并发取代时，必须真正中止底层 HTTP 请求与排队中的任务，
// 不能只让 settleWithin 超时返回而让 115 调用继续占用限流队列。
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { request } = require('../lib/http');
const { RateLimiter } = require('../lib/ratelimit');

test('http.request：AbortSignal 中止在途请求，不等待响应超时', async () => {
  const server = http.createServer((req, res) => {
    req.resume(); // 故意不响应，模拟 115 卡住
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const controller = new AbortController();
    const started = Date.now();
    const pending = request(`${base}/slow`, { signal: controller.signal, timeout: 5000 });
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(pending, (err) => Boolean(err && err.aborted));
    assert.ok(Date.now() - started < 1000, 'abort 应立即结束请求');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('http.request：已 abort 的 signal 直接拒绝，不发起连接', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    request('http://127.0.0.1:1/never', { signal: controller.signal }),
    (err) => Boolean(err && err.aborted),
  );
});

test('RateLimiter：排队中的任务被 abort 后立即移除，不占用后续队列', async () => {
  const limiter = new RateLimiter({ concurrency: 1, minIntervalMs: 0, maxPerMinute: 100 });
  let release;
  const blocker = limiter.run(() => new Promise((resolve) => { release = resolve; }));
  const controller = new AbortController();
  let abortedRan = false;
  const aborted = limiter.run(async () => { abortedRan = true; return 'aborted'; }, { signal: controller.signal });
  const next = limiter.run(async () => 'next');
  controller.abort();
  await assert.rejects(aborted, (err) => Boolean(err && err.aborted));
  assert.equal(abortedRan, false);
  release();
  assert.equal(await blocker, undefined);
  assert.equal(await next, 'next');
  assert.equal(abortedRan, false);
});
