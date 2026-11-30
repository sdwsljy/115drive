'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { probeAnonymous, LinkProbe } = require('../lib/linkprobe');

/** 起一个假 CDN，handlers 决定 HEAD / GET 怎么回。 */
async function fakeUpstream({ head, get } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method);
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
