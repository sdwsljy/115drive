'use strict';
// Temporary review probe (deleted after use).
const http = require('node:http');
const PORT = Number(process.env.PORT || 18147);

function req(path, opts = {}) {
  return new Promise((resolve) => {
    const r = http.request(
      { host: '127.0.0.1', port: PORT, path, method: opts.method || 'GET', headers: opts.headers || {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 100) })
        );
        res.on('error', (e) => resolve({ status: 'res-error', body: e.message }));
      }
    );
    r.on('error', (e) => resolve({ status: 'req-error', body: e.message }));
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

(async () => {
  console.log('malformed percent  :', JSON.stringify(await req('/%E0%A4%A')));
  console.log('traversal          :', JSON.stringify(await req('/..%2f..%2fbackend%2fserver.js')));
  console.log('ssrf thumb         :', JSON.stringify(await req('/api/thumb?u=http%3A%2F%2F127.0.0.1%3A18147%2Fapi%2Fstatus')));
  const big = Buffer.alloc(3 * 1024 * 1024, 0x61);
  console.log(
    'oversize json      :',
    JSON.stringify(
      await req('/api/login/cookie', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(big.length) },
        body: big,
      })
    )
  );
  console.log('still alive        :', JSON.stringify(await req('/api/status')));
})();
