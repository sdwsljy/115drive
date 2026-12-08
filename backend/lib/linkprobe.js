'use strict';

/**
 * 播放直链探测：判断 115 的 CDN 直链能不能被「第三方播放器/Emby」直接取到。
 *
 * 为什么需要：/p/<id> 有两种播放模式——302 跳转（省 NAS 带宽）和代理（稳）。
 * 302 能不能用，取决于 CDN 是否允许**匿名请求**（没有我们的登录 Cookie、没有
 * Referer、UA 是 Emby/ffmpeg 的）。这个判断不能只看我们自己的请求（我们带 Cookie
 * 一定成功），必须用播放器那种「裸请求」去试一次。
 *
 * 探测策略（尽量少打扰 CDN）：
 *   1. 先 HEAD；HEAD 被拒（403/405/501）时用 `Range: bytes=0-0` 的 GET 再试一次；
 *   2. 200/206/3xx 视为可用；4xx/5xx 视为不可用；
 *   3. 结果按 fileId 缓存（默认 5 分钟），避免每次播放都探测。
 */

const http = require('node:http');
const https = require('node:https');

/** Emby 服务端 ffprobe 常见的 UA；用它探测最接近真实播放时的请求。 */
const PROBE_UA = 'Emby/4.8.0.0 (Linux; Android 12)';

function once(url, method, { ua = PROBE_UA, timeoutMs = 8000, range = '' } = {}) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({ status: 0, headers: {}, error: 'URL 不合法' });
      return;
    }
    const transport = target.protocol === 'http:' ? http : https;
    const headers = { 'User-Agent': ua, Accept: '*/*' };
    if (range) headers.Range = range;
    const req = transport.request(target, { method, headers, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ status: res.statusCode || 0, headers: res.headers || {} });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ status: 0, headers: {}, error: err.message }));
    req.end();
  });
}

/**
 * 探测一个直链是否能被匿名取到（只发 1~2 个请求）。
 * @returns {Promise<{ok: boolean, status: number, via: string, headers: object}>}
 */
async function probeAnonymous(url, { ua = PROBE_UA, timeoutMs = 8000 } = {}) {
  const head = await once(url, 'HEAD', { ua, timeoutMs });
  if (head.status >= 200 && head.status < 400) {
    return { ok: true, status: head.status, via: 'head', headers: head.headers };
  }
  // HEAD 被拒不代表 GET 不行：部分 CDN 节点不支持 HEAD，或对它单独限流。
  if (head.status === 403 || head.status === 405 || head.status === 501 || head.status === 0) {
    const ranged = await once(url, 'GET', { ua, timeoutMs, range: 'bytes=0-0' });
    if (ranged.status >= 200 && ranged.status < 400) {
      return { ok: true, status: ranged.status, via: 'range', headers: ranged.headers };
    }
    return { ok: false, status: ranged.status || head.status, via: 'range', headers: ranged.headers || {} };
  }
  return { ok: false, status: head.status, via: 'head', headers: head.headers || {} };
}

/** 带 TTL 的探测结果缓存（key 用 fileId，避免同名文件互相影响）。 */
class LinkProbe {
  constructor({ ttlMs = 5 * 60 * 1000, failureTtlMs = 30 * 1000, max = 500 } = {}) {
    this.ttlMs = ttlMs;
    // 失败结果只短缓存：CDN 节点抽风/限流是暂时的，30 秒后让播放再试一次，
    // 不然一次探测失败会让这个文件在 5 分钟内都只能走代理。
    this.failureTtlMs = failureTtlMs;
    this.max = max;
    this.map = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > (hit.ttlMs || this.ttlMs)) {
      this.map.delete(key);
      return null;
    }
    return hit;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { ...value, at: Date.now(), ttlMs: value.ok ? this.ttlMs : this.failureTtlMs });
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(fileId) {
    if (fileId === undefined) {
      this.map.clear();
      return;
    }
    const prefix = `${String(fileId)}\0`;
    for (const key of this.map.keys()) {
      if (key.startsWith(prefix)) this.map.delete(key);
    }
  }

  /**
   * 判断某个文件的直链能否 302 给播放器。
   * @param {string} fileId
   * @param {string} url 换到的直链
   */
  async inspect(fileId, url, options = {}) {
    // 302 后播放器用自己的 UA 请求 CDN，探测也必须用同一个 UA；
    // 不同播放器的结果不能共用缓存，否则会把「这个 UA 能播」错误地套到另一个 UA 上。
    const key = `${String(fileId)}\0${String(options.ua || '')}`;
    const cached = this.get(key);
    if (cached && cached.url === url) return cached;
    const result = await probeAnonymous(url, options);
    const value = { ...result, url };
    this.set(key, value);
    return value;
  }
}

module.exports = { LinkProbe, probeAnonymous, PROBE_UA };
