'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { probeAnonymous, LinkProbe } = require('../lib/linkprobe');

/** 起一个假 CDN，handlers 决定 HEAD / GET 怎么回。 */
async function fakeUpstream({ head, get } = {}) {
  const seen = [];
  const seenUas = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method);
    seenUas.push(String(req.headers['user-agent'] || ''));
    const handler = req.method === 'HEAD' ? head : get;
    if (!handler) {
      res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': '1024' });
      res.end(req.method === 'HEAD' ? undefined : 'x');
      return;
    }
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/d/pc1`,
    seen,
    seenUas,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('probeAnonymous：HEAD 200 就算可匿名访问', async () => {
  const up = await fakeUpstream();
  const out = await probeAnonymous(up.url);
  assert.equal(out.ok, true);
  assert.equal(out.via, 'head');
  assert.equal(out.status, 200);
  assert.equal(out.headers['content-length'], '1024');
  await up.close();
});

test('probeAnonymous：HEAD 405 时退化成 Range GET，206 也判可用', async () => {
  const up = await fakeUpstream({
    head: (req, res) => {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end();
    },
    get: (req, res) => {
      assert.match(String(req.headers.range || ''), /bytes=0-0/);
      res.writeHead(206, { 'Content-Type': 'video/x-matroska', 'Content-Range': 'bytes 0-0/1024' });
      res.end('x');
    },
  });
  const out = await probeAnonymous(up.url);
  assert.equal(out.ok, true);
  assert.equal(out.via, 'range');
  assert.equal(out.status, 206);
  await up.close();
});

test('probeAnonymous：HEAD 与 GET 都是 403 时判不可匿名访问', async () => {
  const up = await fakeUpstream({
    head: (req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end();
    },
    get: (req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('no cookie value');
    },
  });
  const out = await probeAnonymous(up.url);
  assert.equal(out.ok, false);
  assert.equal(out.status, 403);
  await up.close();
});

test('LinkProbe：按播放器 UA 隔离缓存，并把 UA 带给 CDN', async () => {
  const up = await fakeUpstream();
  const probe = new LinkProbe({ ttlMs: 60_000 });
  const emby = await probe.inspect('42', up.url, { ua: 'Emby/4.8.0.0' });
  const again = await probe.inspect('42', up.url, { ua: 'Emby/4.8.0.0' });
  assert.equal(emby.ok, true);
  assert.equal(again.ok, true);
  assert.equal(up.seen.length, 1, '同 UA 同 URL 应复用探测结果');
  assert.deepEqual(up.seenUas, ['Emby/4.8.0.0']);

  await probe.inspect('42', up.url, { ua: 'VLC/3.0.20' });
  assert.equal(up.seen.length, 2, '不同 UA 必须重新探测');
  assert.equal(up.seenUas.at(-1), 'VLC/3.0.20');
  await up.close();
});

test('LinkProbe：失败结果只短缓存，30 秒后允许重新探测', async () => {
  const up = await fakeUpstream({
    head: (req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end();
    },
    get: (req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('no');
    },
  });
  const probe = new LinkProbe({ ttlMs: 60_000, failureTtlMs: 20 });
  const first = await probe.inspect('42', up.url);
  const cached = await probe.inspect('42', up.url);
  assert.equal(first.ok, false);
  assert.equal(cached.ok, false);
  assert.equal(up.seen.length, 2, '失败结果应缓存，不能每个请求都打 CDN');

  await new Promise((resolve) => setTimeout(resolve, 35));
  await probe.inspect('42', up.url);
  assert.equal(up.seen.length, 4, '失败缓存过期后应重新探测');
  await up.close();
});

test('LinkProbe：同一文件同一 URL 五分钟内只探测一次，URL 变了重新探测', async () => {
  const up = await fakeUpstream();
  const probe = new LinkProbe({ ttlMs: 60_000 });
  const first = await probe.inspect('42', up.url);
  const second = await probe.inspect('42', up.url);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(up.seen.length, 1);

  const changed = await probe.inspect('42', `${up.url}?t=2`);
  assert.equal(changed.ok, true);
  assert.equal(up.seen.length, 2);

  probe.clear('42');
  await probe.inspect('42', `${up.url}?t=2`);
  assert.equal(up.seen.length, 3);
  await up.close();
});
