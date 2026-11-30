'use strict';

// 探一下这个播放地址到底能不能播：HEAD → 看是否 302；再 GET Range 取 1KB 看真实字节。
const http = require('node:http');
const https = require('node:https');

const target = 'http://192.168.31.205:9955/p/3419182426747881248?sig=32189cb6de3ca220ca5e66e4023b1ce9&v=1';

function call(url, { method = 'GET', headers = {}, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      u,
      { method, headers, timeout },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total <= 2048) chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            bytes: total,
          }),
        );
      },
    );
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (err) => resolve({ error: `${err.code || ''} ${err.message}`.trim() }));
    req.end();
  });
}

(async () => {
  console.log('== HEAD ==');
  const head = await call(target, { method: 'HEAD' });
  if (head.error) return console.log('HEAD 失败:', head.error);
  console.log(head.status, JSON.stringify(head.headers, null, 0).slice(0, 600));

  console.log('\n== GET (no range) ==');
  const get = await call(target, { headers: { Range: 'bytes=0-1023' } });
  if (get.error) return console.log('GET 失败:', get.error);
  console.log(get.status, 'bytes=', get.bytes);
  console.log('content-type:', get.headers['content-type']);
  console.log('content-range:', get.headers['content-range']);
  console.log('location:', get.headers.location || '-');
  console.log('server:', get.headers.server || '-');
  console.log('first bytes:', JSON.stringify(get.body.subarray(0, 64).toString('latin1')));

  // 如果是 302，跟一下 Location（CDN）
  const loc = get.headers.location || head.headers.location;
  if (loc && /^https?:\/\//.test(loc)) {
    console.log('\n== follow Location (Range 0-1023) ==');
    const cdn = await call(loc, { headers: { Range: 'bytes=0-1023', 'User-Agent': 'Emby/4.8.0.0' } });
    if (cdn.error) return console.log('CDN 失败:', cdn.error);
    console.log(cdn.status, 'bytes=', cdn.bytes);
    console.log('content-type:', cdn.headers['content-type']);
    console.log('content-range:', cdn.headers['content-range']);
    console.log('host:', new URL(loc).host);
  }
})();
