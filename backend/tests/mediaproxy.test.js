'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');

const { createMediaProxy } = require('../lib/mediaproxy');

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

async function startProxy(cfg, api) {
  const proxy = createMediaProxy({ getConfig: () => cfg, getApi: () => api, logger: { info() {}, warn() {} } });
  const server = await listen((req, res) => proxy.handle(req, res, new URL(req.url, 'http://localhost')));
  return { ...server, proxy };
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(base, url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('media proxy Emby: intercept stream, resolve with player UA, 302', async () => {
  let itemUa = '';
  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/emby/Items')) {
      assert.match(req.url, /Ids=item1/);
      assert.match(req.url, /api_key=key1/);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Items: [{ MediaSources: [{ Id: 'm1', Path: 'http://nas:8099/p/42?sig=s&exp=1' }] }],
      }));
      return;
    }
    if (req.url.startsWith('/emby/videos/item1/stream')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end('origin-stream');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const proxy = await startProxy(
    { enabled: true, type: 'emby', upstream: upstream.base },
    {
      async downloadUrlByFileId(fileId, opts = {}) {
        assert.equal(fileId, '42');
        itemUa = opts.ua;
        return { url: 'https://cdn.test/42', ua: opts.ua };
      },
    },
  );
  try {
    const res = await request(proxy.base, '/emby/videos/item1/stream?api_key=key1&MediaSourceId=m1', {
      headers: { 'user-agent': 'Emby/4.8.0.0' },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://cdn.test/42');
    assert.equal(res.headers['content-length'], '0');
    assert.equal(itemUa, 'Emby/4.8.0.0');
    assert.equal(proxy.proxy.getStats().redirect, 1);
    assert.equal(proxy.proxy.getStats().lastMode, 'redirect');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('media proxy Emby: missing player UA falls back to passthrough, no 502', async () => {
  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/emby/Items')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Items: [{ MediaSources: [{ Id: 'm1', Path: 'http://nas:8099/p/42?sig=s&exp=1' }] }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end('origin-fallback');
  });
  let linkCalls = 0;
  const proxy = await startProxy(
    { enabled: true, type: 'emby', upstream: upstream.base },
    { async downloadUrlByFileId() { linkCalls += 1; return { url: 'https://cdn.test/42' }; } },
  );
  try {
    const res = await request(proxy.base, '/emby/videos/item1/stream?api_key=key1', {});
    assert.equal(res.status, 200);
    assert.equal(res.body, 'origin-fallback');
    assert.equal(linkCalls, 0);
    assert.equal(proxy.proxy.getStats().fallback, 1);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('media proxy Emby: rewrite PlaybackInfo to proxy stream, then 302', async () => {
  let streamUa = '';
  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/emby/Items/item1/PlaybackInfo')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ItemId: 'item1',
        PlaySessionId: 'session1',
        MediaSources: [{
          Id: 'm1',
          Path: 'http://nas:8099/p/42?sig=s&exp=1',
          SupportsDirectPlay: false,
          SupportsTranscoding: true,
          TranscodingUrl: 'http://upstream/emby/videos/item1/master.m3u8',
        }],
      }));
      return;
    }
    if (req.url.startsWith('/emby/Items?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Items: [{ MediaSources: [{ Id: 'm1', Path: 'http://nas:8099/p/42?sig=s&exp=1' }] }],
      }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const proxy = await startProxy(
    { enabled: true, type: 'emby', upstream: upstream.base },
    {
      async downloadUrlByFileId(fileId, opts = {}) {
        assert.equal(fileId, '42');
        streamUa = opts.ua;
        return { url: 'https://cdn.test/42', ua: opts.ua };
      },
    },
  );
  try {
    const info = await request(proxy.base, '/emby/Items/item1/PlaybackInfo?api_key=key1', {
      method: 'POST',
      headers: { host: 'nas:8099' },
    });
    assert.equal(info.status, 200);
    const payload = JSON.parse(info.body);
    const source = payload.MediaSources[0];
    assert.equal(source.SupportsDirectPlay, true);
    assert.equal(source.SupportsDirectStream, true);
    assert.equal(source.SupportsTranscoding, false);
    assert.equal(source.IsRemote, true);
    assert.equal(source.Protocol, 'Http');
    assert.equal(source.TranscodingUrl, undefined);
    assert.match(source.DirectStreamUrl, /^\/Videos\/item1\/stream\?/);
    assert.match(source.DirectStreamUrl, /MediaSourceId=m1/);
    assert.match(source.DirectStreamUrl, /Static=true/);
    assert.match(source.DirectStreamUrl, /api_key=key1/);
    // Path 必须保持 Emby 原来的值：改成反代地址会让 Emby 服务端自己来 fetch，
    // 产生没有播放器 UA 的请求（真机日志里就是这个问题）。
    assert.equal(source.Path, 'http://nas:8099/p/42?sig=s&exp=1');
    assert.equal(info.headers['content-encoding'], undefined);

    const streamUrl = new URL(source.DirectStreamUrl, 'http://nas:8099');
    const res = await request(proxy.base, streamUrl.pathname + streamUrl.search, {
      headers: { 'user-agent': 'Emby/4.8.0.0' },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://cdn.test/42');
    assert.equal(streamUa, 'Emby/4.8.0.0');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('media proxy Emby: header token and cached PlaybackInfo keep 302 even if stream drops token/UA', async () => {
  let streamUa = '';
  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/emby/Items/item9/PlaybackInfo')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ItemId: 'item9',
        MediaSources: [{ Id: 'm9', Path: 'http://nas:8099/p/99?sig=s&exp=1' }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end('origin');
  });
  const proxy = await startProxy(
    { enabled: true, type: 'emby', upstream: upstream.base },
    {
      async downloadUrlByFileId(fileId, opts = {}) {
        assert.equal(fileId, '99');
        streamUa = opts.ua;
        return { url: 'https://cdn.test/99', ua: opts.ua };
      },
    },
  );
  try {
    const info = await request(proxy.base, '/emby/Items/item9/PlaybackInfo', {
      method: 'POST',
      headers: { 'x-emby-token': 'header-token', 'user-agent': 'EmbyTheater/3.0' },
    });
    assert.equal(info.status, 200);
    const source = JSON.parse(info.body).MediaSources[0];
    // 没有 api_key 查询参数时，token 要从 header 补进 DirectStreamUrl。
    assert.match(source.DirectStreamUrl, /api_key=header-token/);

    // 模拟 Emby 客户端丢掉 api_key 且不带 UA：用 PlaybackInfo 缓存 + 记录的 UA。
    const res = await request(proxy.base, '/emby/videos/item9/stream?MediaSourceId=m9', {});
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://cdn.test/99');
    assert.equal(streamUa, 'EmbyTheater/3.0');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('media proxy fnTV: cache PlaybackInfo, read .strm, then 302', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mp-fntv-'));
  const strm = path.join(dir, 'movie.strm');
  await fsp.writeFile(strm, 'http://nas:8099/p/42?sig=s&exp=1\n');
  let streamUa = '';
  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/PlaybackInfo')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ItemId: 'item1',
        MediaSources: [{ Id: 'm1', Path: strm }],
      }));
      return;
    }
    if (req.url.startsWith('/stream.mp4')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end('origin-fntv');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const proxy = await startProxy(
    { enabled: true, type: 'fntv', upstream: upstream.base },
    {
      async downloadUrlByFileId(fileId, opts = {}) {
        assert.equal(fileId, '42');
        streamUa = opts.ua;
        return { url: 'https://cdn.test/42', ua: opts.ua };
      },
    },
  );
  try {
    const info = await request(proxy.base, '/PlaybackInfo?ItemId=item1', { method: 'POST' });
    assert.equal(info.status, 200);
    const res = await request(proxy.base, '/stream.mp4?MediaSourceId=m1', {
      headers: { 'user-agent': 'fnTV/1.0' },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://cdn.test/42');
    assert.equal(streamUa, 'fnTV/1.0');
  } finally {
    await proxy.close();
    await upstream.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('media proxy 多目标：按端口路由，额外监听可独立启动', async () => {
  const upstream = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`target:${req.url}`);
  });
  const extraPort = await freePort();
  const cfg = {
    emby: { enabled: true, upstream: upstream.base, port: 8099 },
    fntv: { enabled: true, upstream: upstream.base, port: extraPort },
  };
  const proxy = createMediaProxy({
    getConfig: () => cfg,
    getApi: () => ({}),
    getMainPort: () => 8099,
    logger: { info() {}, warn() {} },
  });
  try {
    assert.equal(proxy.targetForPort(8099), 'emby');
    assert.equal(proxy.targetForPort(extraPort), 'fntv');
    assert.equal(proxy.targetForPort(1), '');
    await proxy.sync();
    const res = await request(`http://127.0.0.1:${extraPort}`, '/hello');
    assert.equal(res.status, 200);
    assert.equal(res.body, 'target:/hello');
    const status = proxy.status();
    assert.ok(status.listening.some((item) => item.port === extraPort && item.target === 'fntv'));
    assert.ok(!status.errors.fntv);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('media proxy 多目标：302 统计按目标隔离，聚合值也正确', async () => {
  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/emby/Items')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Items: [{ MediaSources: [{ Id: 'm1', Path: 'http://nas:8099/p/42?sig=s&exp=1' }] }] }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const cfg = {
    emby: { enabled: true, upstream: upstream.base, port: 8099 },
    fntv: { enabled: false, upstream: '', port: 8098 },
  };
  const proxy = createMediaProxy({
    getConfig: () => cfg,
    getApi: () => ({ async downloadUrlByFileId() { return { url: 'https://cdn.test/42' }; } }),
    getMainPort: () => 8099,
    logger: { info() {}, warn() {} },
  });
  const server = await listen((req, res) => proxy.handle('emby', req, res, new URL(req.url, 'http://localhost')));
  try {
    const res = await request(server.base, '/emby/videos/item1/stream?api_key=key1&MediaSourceId=m1', {
      headers: { 'user-agent': 'Emby/4.8.0.0' },
    });
    assert.equal(res.status, 302);
    const stats = proxy.getStats();
    assert.equal(stats.redirect, 1);
    assert.equal(stats.targets.emby.redirect, 1);
    assert.equal(stats.targets.fntv.redirect, 0);
  } finally {
    await proxy.close();
    await server.close();
    await upstream.close();
  }
});
