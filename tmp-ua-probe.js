const https = require('node:https');
const uas = [
  ['node', 'node'],
  ['chrome', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
  ['115browser', 'Mozilla/5.0 115Browser/36.0.1'],
  ['115disk', 'Mozilla/5.0 115disk/30.1.0'],
  ['115pc', 'Mozilla/5.0 115PC/2.0.3.6'],
];
function probe(ua) {
  return new Promise((resolve) => {
    const body = 'data=abc';
    const req = https.request({
      hostname: 'proapi.115.com',
      path: '/app/chrome/downurl?t=' + Math.floor(Date.now()/1000),
      method: 'POST',
      headers: {
        'User-Agent': ua,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'Referer': 'https://115.com/',
        'Accept': '*/*',
      },
      timeout: 15000,
    }, (res) => {
      let t = '';
      res.on('data', (c) => { if (t.length < 200) t += c.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode, body: t.replace(/\s+/g, ' ').slice(0, 160) }));
    });
    req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message }));
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}
(async () => {
  for (const [name, ua] of uas) {
    const r = await probe(ua);
    console.log(name.padEnd(11), r.status, r.body);
  }
})();
