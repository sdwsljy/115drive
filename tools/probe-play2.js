'use strict';

// 用同一个路径去探 8099（应用实际监听的端口），对比 9955。
const http = require('node:http');
const https = require('node:https');

const id = '3419182426747881248';
const sig = '32189cb6de3ca220ca5e66e4023b1ce9';
const urls = [
  `http://192.168.31.205:8099/p/${id}?sig=${sig}&v=1`,
];

function call(url, { method = 'GET', headers = {}, timeout = 10000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, timeout }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (c) => { total += c.length; if (total <= 4096) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), bytes: total }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ error: `${err.code || ''} ${err.message}`.trim() }));
    req.end();
  });
}

(async () => {
  for (const url of urls) {
    console.log('==', url);
    const head = await call(url, { method: 'HEAD' });
    if (head.error) { console.log('HEAD 失败:', head.error); continue; }
    console.log('HEAD', head.status, '| type:', head.headers['content-type'], '| len:', head.headers['content-length'], '| ranges:', head.headers['accept-ranges']);

    const get = await call(url, { headers: { Range: 'bytes=0-1023' } });
    if (get.error) { console.log('GET 失败:', get.error); continue; }
    console.log('GET', get.status, '| bytes:', get.bytes, '| type:', get.headers['content-type'], '| range:', get.headers['content-range']);
    if (get.headers.location) console.log('Location:', get.headers.location);
    console.log('body head:', JSON.stringify(get.body.subarray(0, 80).toString('latin1')));
    if (get.bytes && get.status === 200 && /video|octet|matroska|mp4/.test(String(get.headers['content-type']))) {
      console.log('→ 看起来是真实视频字节（可直接播放）');
    }

    const loc = get.headers.location || head.headers.location;
    if (loc) {
      console.log('\n== follow Location ==');
      const cdn = await call(loc, { headers: { Range: 'bytes=0-1023', 'User-Agent': 'Emby/4.8.0.0' } });
      if (cdn.error) { console.log('CDN 失败:', cdn.error); continue; }
      console.log('CDN', cdn.status, '| bytes:', cdn.bytes, '| type:', cdn.headers['content-type'], '| range:', cdn.headers['content-range']);
      console.log('CDN body head:', JSON.stringify(cdn.body.subarray(0, 60).toString('latin1')));
    }
  }
})();
