const https = require('https');

function req(method, url, headers, body) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const r = https.request(
      { hostname: u.hostname, path: u.pathname + u.search, method, headers, timeout: 12000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 160) })
        );
      }
    );
    r.on('error', (e) => resolve({ status: 0, error: e.message }));
    r.on('timeout', () => {
      r.destroy();
      resolve({ status: -1, error: 'timeout' });
    });
    if (body) r.end(body);
    else r.end();
  });
}

(async () => {
  const t = Math.floor(Date.now() / 1000);
  const ua = 'Mozilla/5.0 115Browser/27.0.5.7';
  const h = { 'User-Agent': ua, Accept: 'application/json, text/plain, */*', Referer: 'https://115.com/' };
  const checks = [
    ['POST proapi share/downurl', 'POST', 'https://proapi.115.com/app/share/downurl?t=' + t, { ...h, 'Content-Type': 'application/x-www-form-urlencoded' }, 'data=abc'],
    ['GET  webapi share/downurl', 'GET', 'https://webapi.115.com/share/downurl?share_code=abc&receive_code=1234&file_id=1', h, null],
    ['GET  webapi share/snap', 'GET', 'https://115cdn.com/webapi/share/snap?share_code=abc&receive_code=1234&cid=0&limit=20&offset=0&format=json', { ...h, Referer: 'https://115cdn.com/s/abc?password=1234&' }, null],
    ['GET  webapi files/download2', 'GET', 'https://webapi.115.com/files/download?pickcode=abc', h, null],
    ['POST proapi app/desktop/downurl', 'POST', 'https://proapi.115.com/app/desktop/downurl?t=' + t, { ...h, 'Content-Type': 'application/x-www-form-urlencoded' }, 'data=abc'],
    ['POST proapi app/web/downurl', 'POST', 'https://proapi.115.com/app/web/downurl?t=' + t, { ...h, 'Content-Type': 'application/x-www-form-urlencoded' }, 'data=abc'],
  ];
  for (const [label, method, url, headers, body] of checks) {
    const r = await req(method, url, headers, body);
    console.log(label, '->', r.status, r.body || r.error);
  }
})();
