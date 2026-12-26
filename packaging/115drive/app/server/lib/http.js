'use strict';

/**
 * Tiny HTTP helper shared by the 115 client, login flow and OSS uploader.
 * Built on node:https only — no third-party dependencies.
 */
const https = require('node:https');
const http = require('node:http');
const zlib = require('node:zlib');
const { URL } = require('node:url');

const DEFAULT_TIMEOUT = 30000;

const agent = new https.Agent({ keepAlive: true, maxSockets: 8 });

class HttpError extends Error {
  constructor(message, { status, url, body } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

function decodeBody(res, raw) {
  const enc = String(res.headers['content-encoding'] || '').toLowerCase();
  if (enc === 'gzip') return zlib.gunzipSync(raw);
  if (enc === 'deflate') {
    try {
      return zlib.inflateSync(raw);
    } catch {
      return zlib.inflateRawSync(raw);
    }
  }
  if (enc === 'br') return zlib.brotliDecompressSync(raw);
  return raw;
}

/**
 * @param {string} url
 * @param {object} [opts]
 * @param {'GET'|'POST'|'PUT'|'DELETE'} [opts.method]
 * @param {object} [opts.query]   query parameters (undefined values skipped)
 * @param {object|string} [opts.form] urlencoded body, or raw string body
 * @param {object} [opts.headers]
 * @param {number} [opts.timeout]
 * @param {AbortSignal} [opts.signal] 取消信号：中止后立即销毁底层请求（overview 超时/并发取代用）
 * @param {boolean} [opts.parseJson] default true
 */
function request(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const signal = opts.signal;
    const abortError = () => {
      const reason = signal && signal.reason;
      if (reason instanceof Error) {
        try { reason.aborted = true; } catch { /* 忽略不可扩展的 reason */ }
        return reason;
      }
      const err = new Error('请求已取消');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      err.aborted = true;
      return err;
    };
    let target;
    try {
      target = new URL(url);
      if (opts.query) {
        for (const [k, v] of Object.entries(opts.query)) {
          if (v !== undefined && v !== null) target.searchParams.set(k, String(v));
        }
      }
    } catch (err) {
      reject(err);
      return;
    }
    if (signal && signal.aborted) {
      reject(abortError());
      return;
    }

    const headers = {
      'User-Agent': 'Mozilla/5.0 115Browser/27.0.5.7',
      Accept: 'application/json, text/plain, */*',
      'Accept-Encoding': 'identity',
      ...(opts.headers || {}),
    };

    let body;
    if (typeof opts.form === 'string') {
      body = Buffer.from(opts.form, 'utf8');
    } else if (opts.form) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.form)) {
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) v.forEach((item) => params.append(k, String(item)));
        else params.append(k, String(v));
      }
      body = Buffer.from(params.toString(), 'utf8');
    } else if (opts.body) {
      body = opts.body;
    }

    if (body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (body) headers['Content-Length'] = String(body.length);

    const transport = target.protocol === 'http:' ? http : https;
    const req = transport.request(
      target,
      {
        method: opts.method || (body ? 'POST' : 'GET'),
        headers,
        agent: target.protocol === 'https:' ? agent : undefined,
        timeout: opts.timeout || DEFAULT_TIMEOUT,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        // 4xx/5xx 的 body 可能是整页 HTML，没必要全收进内存：够诊断就停。
        const limit = res.statusCode >= 400 ? 64 * 1024 : Infinity;
        res.on('data', (c) => {
          total += c.length;
          if (total <= limit) chunks.push(c);
          else if (total - c.length <= limit) chunks.push(c.subarray(0, limit - (total - c.length)));
        });
        res.on('error', (err) => { cleanup(); reject(err); });
        res.on('end', () => {
          cleanup();
          const raw = Buffer.concat(chunks);
          const truncated = total > limit;
          let decoded;
          if (truncated) {
            // 截断的 body 无法解压，直接用原始字节做错误摘要即可。
            decoded = raw;
          } else {
            try {
              decoded = decodeBody(res, raw);
            } catch (err) {
              reject(new HttpError(`cannot decode response: ${err.message}`, { status: res.statusCode, url }));
              return;
            }
          }
          const text = decoded.toString('utf8');
          const contentType = String(res.headers['content-type'] || '');
          const result = { status: res.statusCode, headers: res.headers, text, raw: decoded };
          if (opts.parseJson !== false && /json/i.test(contentType)) {
            try {
              result.json = JSON.parse(text);
            } catch {
              result.json = undefined;
            }
          } else if (opts.parseJson !== false) {
            try {
              result.json = JSON.parse(text);
            } catch {
              /* not json */
            }
          }
          if (res.statusCode >= 400 && !opts.allowStatus) {
            reject(new HttpError(`HTTP ${res.statusCode} for ${target.pathname}`, { status: res.statusCode, url, body: text.slice(0, 300) }));
            return;
          }
          // 未登录时 115 常把接口 302 到登录页；跟着跳只会拿到 HTML，不如直接把跳转当作结果。
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && !opts.noRedirect) {
            const redirects = (opts.redirects || 0) + 1;
            if (redirects > 3) {
              reject(new HttpError(`too many redirects for ${target.pathname}`, { status: res.statusCode, url }));
              return;
            }
            const next = new URL(res.headers.location, target).toString();
            // 302/303 按浏览器语义转 GET 并丢 body：115 未登录时 302 到登录页，
            // 若继续用 POST+表单重发会把表单打到登录页上。
            const asGet =
              res.statusCode === 303 || res.statusCode === 302
                ? { form: undefined, body: undefined, method: 'GET' }
                : {};
            resolve(request(next, { ...opts, redirects, ...asGet }));
            return;
          }
          resolve(result);
        });
      }
    );

    let cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    function onAbort() {
      cleanup();
      try { req.destroy(abortError()); } catch { /* 请求可能已结束 */ }
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    req.on('timeout', () => {
      cleanup();
      req.destroy(new HttpError(`timeout after ${opts.timeout || DEFAULT_TIMEOUT}ms: ${target.pathname}`));
    });
    req.on('error', (err) => { cleanup(); reject(err); });
    if (body) req.end(body);
    else req.end();
  });
}

module.exports = { request, HttpError };
