'use strict';

/**
 * QR-code login against 115's web passport. Flow:
 *   1. token()   -> {uid, time, sign} + qrcode image (scan with the 115 app)
 *   2. status()  -> 0 waiting / 1 scanned / 2 confirmed / -1 expired / -2 cancelled
 *   3. confirm() -> exchanges uid for UID/CID/SEID/KID cookies
 */
const { request } = require('./http');
const { RateLimiter } = require('./ratelimit');

const QR_BASE = 'https://qrcodeapi.115.com';
const PASSPORT = 'https://passportapi.115.com';
const UA = 'Mozilla/5.0 115Browser/27.0.5.7';

// 扫码相关接口同样走 115 风控：限制申请二维码的频率与并发轮询数。
// 轮询是长连接（最长 20s），所以并发上限设 3、不占普通业务预算。
const loginLimiter = new RateLimiter({ concurrency: 3, minIntervalMs: 1200, maxPerMinute: 40 });

// token() 的“两次申请至少间隔 1.5s”必须是原子的：并发点两下“刷新二维码”时，
// 两个请求都会读到旧 lastTokenAt 从而一起打出去。用一条串行链兜住。
let tokenChain = Promise.resolve();
let lastTokenAt = 0;

async function token() {
  const run = tokenChain.then(async () => {
    const wait = Math.max(0, 1500 - (Date.now() - lastTokenAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastTokenAt = Date.now();
    return loginLimiter.run(() =>
      request(`${QR_BASE}/api/1.0/web/1.0/token/`, {
        headers: { 'User-Agent': UA },
      })
    );
  });
  // 链要活着，但错误要让本次调用方看到。
  tokenChain = run.then(
    () => undefined,
    () => undefined
  );
  const res = await run;
  const json = res.json || {};
  const data = json.data || {};
  if (!data.uid) throw new Error(json.message || 'cannot obtain qr token');
  return {
    uid: String(data.uid),
    time: String(data.time),
    sign: String(data.sign),
    qrcode: data.qrcode || '',
  };
}

async function status(uid, time, sign) {
  // This endpoint is a long poll: it holds the connection until the state
  // changes (or ~30s elapse). A timeout simply means "still waiting".
  let res;
  try {
    res = await loginLimiter.run(() =>
      request(`${QR_BASE}/get/status/`, {
        query: { uid, time, sign, _: Date.now() },
        headers: { 'User-Agent': UA },
        timeout: 20000,
      })
    );
  } catch (err) {
    if (/timeout/i.test(err.message)) return { code: 0, state: 0, message: 'waiting' };
    throw err;
  }
  const json = res.json || {};
  const data = json.data || {};
  return { code: Number(json.code ?? 0), state: Number(data.status ?? 0), message: json.message || '' };
}

async function confirm(uid) {
  const res = await loginLimiter.run(() =>
    request(`${PASSPORT}/app/1.0/web/1.0/login/qrcode/`, {
      method: 'POST',
      form: { app: 'web', account: uid },
      headers: { 'User-Agent': UA },
    })
  );
  const json = res.json || {};
  const cookie = (json.data && json.data.cookie) || {};
  const out = {};
  for (const key of ['UID', 'CID', 'SEID', 'KID']) {
    if (cookie[key]) out[key] = String(cookie[key]);
  }
  if (!out.UID || !out.SEID) {
    throw new Error(json.message || 'login not confirmed yet');
  }
  return out;
}

/** Raw PNG bytes for the QR code (115 renders a mac-style QR image). */
async function image(uid) {
  const res = await loginLimiter.run(() =>
    request(`${QR_BASE}/api/1.0/mac/1.0/qrcode`, {
      query: { uid, _: Date.now() },
      headers: { 'User-Agent': UA },
      parseJson: false,
    })
  );
  return { contentType: res.headers['content-type'] || 'image/png', body: res.raw };
}

module.exports = { token, status, confirm, image };
