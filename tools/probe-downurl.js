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
          resolve({
            status: res.statusCode,
            allow: res.headers.allow,
            ctype: res.headers['content-type'],
            body: Buffer.concat(chunks).toString('utf8').slice(0, 200),
          })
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
  const base = {
    'User-Agent': 'Mozilla/5.0 115Desktop/2.0.3.6',
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://115.com/',
  };
  const url = 'https://proapi.115.com/app/chrome/downurl?t=' + t;
  console.log('POST form  ', JSON.stringify(await req('POST', url, { ...base, 'Content-Type': 'application/x-www-form-urlencoded' }, 'data=abc')));
  console.log('POST jsonct', JSON.stringify(await req('POST', url, { ...base, 'Content-Type': 'application/json' }, 'data=abc')));
  console.log('GET        ', JSON.stringify(await req('GET', url + '&data=abc', base)));
  console.log('OPTIONS    ', JSON.stringify(await req('OPTIONS', url, base)));
  console.log(
    'GET webapi ',
    JSON.stringify(
      await req('GET', 'https://webapi.115.com/files/download?pickcode=abcdefg', {
        'User-Agent': 'Mozilla/5.0 115Browser/27.0.5.7',
        Referer: 'https://115.com/',
      })
    )
  );
})();
